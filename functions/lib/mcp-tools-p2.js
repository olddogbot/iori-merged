// functions/lib/mcp-tools-p2.js
// MCP 工具实现（项目2 单文件版移植）：站点/书签增删改查、分类管理、设置、缓存、导出。
// 与 mcp-tools.js（项目1 模块化版）互补：同名工具以本文件的实现为准（线上 Composio
// 连接器与 test/mcp.test.mjs 的行为契约都基于本实现与 { code, data, ... } 包络）。
// 保留项目2 的工具入参命名（catelogId / catalog 等）与返回包络，避免破坏既有客户端。

import { markHomeCacheDirty } from '../_middleware';

// 设置项里带密钥的键名，读写都要挡掉
const SENSITIVE_SETTING_PATTERNS = [/apikey/i, /api_key/i, /secret/i, /token/i, /password/i];

export function isSensitiveSettingKey(key) {
  return SENSITIVE_SETTING_PATTERNS.some((re) => re.test(String(key)));
}

/**
 * MCP 工具调用结果统一包成 content 文本块。
 * 内部返回的 JSON 结构与项目既有 API 保持一致：{ code, data, ... }。
 */
export function toolResult(payload, isError = false) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: 'text', text }],
    isError,
  };
}

// ---------- 工具实现（签名：(env, args)） ----------

async function nav_list_categories(env) {
  const result = await env.NAV_DB.prepare(`
    SELECT c.id, c.catelog, c.sort_order, c.parent_id, c.is_private,
           (SELECT COUNT(*) FROM sites s WHERE s.catelog_id = c.id) AS site_count
    FROM category c
    ORDER BY c.sort_order ASC, c.id ASC
  `).all();

  const rows = result.results || [];
  return {
    code: 200,
    data: rows,
    total: rows.length,
    page: 1,
    pageSize: 10000,
  };
}

async function nav_list_sites(env, args) {
  const page = Math.max(1, Number(args.page) || 1);
  const rawPageSize = Number(args.pageSize);
  const pageSize = Math.min(200, Math.max(1, Number.isFinite(rawPageSize) && rawPageSize > 0 ? rawPageSize : 100));
  const offset = (page - 1) * pageSize;

  const conditions = [];
  const binds = [];

  if (args.catalog !== undefined && args.catalog !== null && String(args.catalog).trim() !== '') {
    conditions.push('(c.catelog = ? OR c.catelog LIKE ?)');
    binds.push(String(args.catalog).trim(), `%${String(args.catalog).trim()}%`);
  }

  if (args.catalogId !== undefined && args.catalogId !== null && String(args.catalogId).trim() !== '') {
    conditions.push('s.catelog_id = ?');
    binds.push(Number(args.catalogId));
  }

  if (args.keyword !== undefined && args.keyword !== null && String(args.keyword).trim() !== '') {
    const kw = `%${String(args.keyword).trim()}%`;
    conditions.push('(s.name LIKE ? OR s.url LIKE ? OR IFNULL(s.desc, "") LIKE ?)');
    binds.push(kw, kw, kw);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const countRow = await env.NAV_DB.prepare(
    `SELECT COUNT(*) AS total FROM sites s LEFT JOIN category c ON c.id = s.catelog_id ${where}`
  ).bind(...binds).first();
  const total = countRow?.total ?? 0;

  const rows = await env.NAV_DB.prepare(`
    SELECT s.id, s.name, s.url, s.logo, s.desc, s.catelog_id, s.catelog_name,
           s.sort_order, s.is_private, s.create_time, s.update_time
    FROM sites s
    LEFT JOIN category c ON c.id = s.catelog_id
    ${where}
    ORDER BY s.catelog_id ASC, s.sort_order ASC, s.id ASC
    LIMIT ? OFFSET ?
  `).bind(...binds, pageSize, offset).all();

  return {
    code: 200,
    data: rows.results || [],
    total,
    page,
    pageSize,
  };
}

function normalizeUrl(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

async function nav_add_site(env, args) {
  const name = String(args.name ?? '').trim();
  if (!name) return toolResult({ code: 400, message: '网站名称不能为空' }, true);

  const url = normalizeUrl(args.url);
  if (!url) return toolResult({ code: 400, message: 'URL 必须是有效的 http/https 地址' }, true);

  const catelogId = Number(args.catelogId);
  if (!Number.isInteger(catelogId) || catelogId <= 0) {
    return toolResult({ code: 400, message: 'catelogId 必须是有效的分类 ID，请先调用 nav_list_categories' }, true);
  }

  const category = await env.NAV_DB.prepare('SELECT id, catelog FROM category WHERE id = ?')
    .bind(catelogId).first();
  if (!category) return toolResult({ code: 404, message: `分类 ID ${catelogId} 不存在` }, true);

  const sortOrder = Number.isFinite(Number(args.sort_order))
    ? Number(args.sort_order)
    : 9999;
  const isPrivate = args.is_private ? 1 : 0;
  const logo = args.logo ? String(args.logo).trim() : '';
  const desc = args.desc ? String(args.desc).trim() : '';

  const result = await env.NAV_DB.prepare(`
    INSERT INTO sites (name, url, logo, desc, catelog_id, catelog_name, sort_order, is_private)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(name, url, logo, desc, catelogId, category.catelog, sortOrder, isPrivate).run();

  await invalidateCaches(env);

  return toolResult({
    code: 200,
    message: '书签已添加',
    data: {
      id: result.meta?.last_row_id ?? null,
      name,
      url,
      catelog_id: catelogId,
      catelog_name: category.catelog,
      sort_order: sortOrder,
      is_private: isPrivate,
    },
  });
}

async function nav_update_site(env, args) {
  const id = Number(args.id);
  if (!Number.isInteger(id) || id <= 0) {
    return toolResult({ code: 400, message: 'id 必须是有效的书签 ID' }, true);
  }

  const existing = await env.NAV_DB.prepare('SELECT * FROM sites WHERE id = ?').bind(id).first();
  if (!existing) return toolResult({ code: 404, message: `书签 ID ${id} 不存在` }, true);

  const updates = {};
  if (args.name !== undefined) {
    const name = String(args.name).trim();
    if (!name) return toolResult({ code: 400, message: '网站名称不能为空' }, true);
    updates.name = name;
  }
  if (args.url !== undefined) {
    const url = normalizeUrl(args.url);
    if (!url) return toolResult({ code: 400, message: 'URL 必须是有效的 http/https 地址' }, true);
    updates.url = url;
  }
  if (args.logo !== undefined) updates.logo = String(args.logo ?? '');
  if (args.desc !== undefined) updates.desc = String(args.desc ?? '');

  if (args.catelogId !== undefined) {
    const catelogId = Number(args.catelogId);
    if (!Number.isInteger(catelogId) || catelogId <= 0) {
      return toolResult({ code: 400, message: 'catelogId 必须是有效的分类 ID' }, true);
    }
    const category = await env.NAV_DB.prepare('SELECT id, catelog FROM category WHERE id = ?')
      .bind(catelogId).first();
    if (!category) return toolResult({ code: 404, message: `分类 ID ${catelogId} 不存在` }, true);
    updates.catelog_id = catelogId;
    updates.catelog_name = category.catelog;
  }
  if (args.sort_order !== undefined && Number.isFinite(Number(args.sort_order))) {
    updates.sort_order = Number(args.sort_order);
  }
  if (args.is_private !== undefined) {
    updates.is_private = args.is_private ? 1 : 0;
  }

  const keys = Object.keys(updates);
  if (keys.length === 0) {
    return toolResult({ code: 400, message: '没有需要更新的字段' }, true);
  }

  const setClause = keys.map((k) => `${k} = ?`).join(', ');
  const values = keys.map((k) => updates[k]);
  values.push(id);

  await env.NAV_DB.prepare(`UPDATE sites SET ${setClause} WHERE id = ?`).bind(...values).run();
  await invalidateCaches(env);

  const updated = await env.NAV_DB.prepare('SELECT * FROM sites WHERE id = ?').bind(id).first();
  return toolResult({ code: 200, message: '书签已更新', data: updated });
}

async function nav_delete_site(env, args) {
  const id = Number(args.id);
  if (!Number.isInteger(id) || id <= 0) {
    return toolResult({ code: 400, message: 'id 必须是有效的书签 ID' }, true);
  }

  const existing = await env.NAV_DB.prepare('SELECT id, name FROM sites WHERE id = ?').bind(id).first();
  if (!existing) return toolResult({ code: 404, message: `书签 ID ${id} 不存在` }, true);

  await env.NAV_DB.prepare('DELETE FROM sites WHERE id = ?').bind(id).run();
  await invalidateCaches(env);

  return toolResult({ code: 200, message: `书签「${existing.name}」已删除`, data: { id } });
}

async function nav_add_category(env, args) {
  const catelog = String(args.catelog ?? '').trim();
  if (!catelog) return toolResult({ code: 400, message: '分类名称不能为空' }, true);

  const parentId = Number.isFinite(Number(args.parent_id)) ? Number(args.parent_id) : 0;
  if (parentId > 0) {
    const parent = await env.NAV_DB.prepare('SELECT id FROM category WHERE id = ?').bind(parentId).first();
    if (!parent) return toolResult({ code: 404, message: `父分类 ID ${parentId} 不存在` }, true);
  }

  const sortOrder = Number.isFinite(Number(args.sort_order)) ? Number(args.sort_order) : 9999;
  const isPrivate = args.is_private ? 1 : 0;

  const result = await env.NAV_DB.prepare(`
    INSERT INTO category (catelog, sort_order, parent_id, is_private)
    VALUES (?, ?, ?, ?)
  `).bind(catelog, sortOrder, parentId, isPrivate).run();

  await invalidateCaches(env);

  return toolResult({
    code: 200,
    message: '分类已创建',
    data: {
      id: result.meta?.last_row_id ?? null,
      catelog,
      parent_id: parentId,
      sort_order: sortOrder,
      is_private: isPrivate,
    },
  });
}

async function nav_delete_category(env, args) {
  const id = Number(args.id);
  if (!Number.isInteger(id) || id <= 0) {
    return toolResult({ code: 400, message: 'id 必须是有效的分类 ID' }, true);
  }

  const existing = await env.NAV_DB.prepare('SELECT id, catelog FROM category WHERE id = ?').bind(id).first();
  if (!existing) return toolResult({ code: 404, message: `分类 ID ${id} 不存在` }, true);

  const siteCount = await env.NAV_DB.prepare('SELECT COUNT(*) AS n FROM sites WHERE catelog_id = ?')
    .bind(id).first();
  if ((siteCount?.n ?? 0) > 0) {
    return toolResult({
      code: 400,
      message: `分类「${existing.catelog}」下还有 ${siteCount.n} 个书签，请先清空再删除`,
    }, true);
  }

  const childCount = await env.NAV_DB.prepare('SELECT COUNT(*) AS n FROM category WHERE parent_id = ?')
    .bind(id).first();
  if ((childCount?.n ?? 0) > 0) {
    return toolResult({
      code: 400,
      message: `分类「${existing.catelog}」下还有 ${childCount.n} 个子分类，请先删除子分类`,
    }, true);
  }

  await env.NAV_DB.prepare('DELETE FROM category WHERE id = ?').bind(id).run();
  await invalidateCaches(env);

  return toolResult({ code: 200, message: `分类「${existing.catelog}」已删除`, data: { id } });
}

async function nav_get_settings(env) {
  const rows = await env.NAV_DB.prepare('SELECT key, value FROM settings ORDER BY key ASC').all();
  const data = {};
  for (const row of rows.results || []) {
    if (isSensitiveSettingKey(row.key)) continue;
    data[row.key] = row.value;
  }
  return { code: 200, data };
}

async function nav_update_settings(env, args) {
  const settings = args.settings;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return toolResult({ code: 400, message: 'settings 必须是一个对象' }, true);
  }

  const entries = Object.entries(settings);
  if (entries.length === 0) {
    return toolResult({ code: 400, message: '没有需要更新的设置项' }, true);
  }

  const rejected = entries.filter(([key]) => isSensitiveSettingKey(key));
  if (rejected.length > 0) {
    return toolResult({
      code: 400,
      message: `敏感设置项不允许通过 MCP 修改：${rejected.map(([k]) => k).join(', ')}`,
    }, true);
  }

  const stmt = env.NAV_DB.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  const batch = entries.map(([key, value]) => stmt.bind(String(key), value === null || value === undefined ? '' : String(value)));
  await env.NAV_DB.batch(batch);

  await invalidateCaches(env);

  const updated = {};
  for (const [key, value] of entries) updated[key] = String(value ?? '');
  return toolResult({ code: 200, message: '设置已更新', data: updated });
}

async function nav_clear_cache(env) {
  // 首页 HTML 缓存 + 图谱缓存都清掉，确保前台立即反映最新数据
  try {
    await env.NAV_AUTH.delete('settings_cache');
  } catch (e) {
    console.error('Failed to clear settings_cache:', e);
  }

  try {
    await markHomeCacheDirty(env);
  } catch (e) {
    console.error('Failed to mark home cache dirty:', e);
  }

  return toolResult({ code: 200, message: '缓存已刷新' });
}

async function nav_export_sites(env) {
  const categories = await env.NAV_DB.prepare(
    'SELECT id, catelog, parent_id, sort_order, is_private FROM category ORDER BY sort_order ASC, id ASC'
  ).all();
  const sites = await env.NAV_DB.prepare(
    `SELECT id, name, url, logo, desc, catelog_id, catelog_name, sort_order, is_private
     FROM sites ORDER BY catelog_id ASC, sort_order ASC, id ASC`
  ).all();

  return {
    code: 200,
    exported_at: new Date().toISOString(),
    categories: categories.results || [],
    sites: sites.results || [],
  };
}

/**
 * 写入后让首页与图谱缓存失效。
 * 复用 _middleware 的 markHomeCacheDirty，避免前台看到旧数据。
 */
async function invalidateCaches(env) {
  try {
    await markHomeCacheDirty(env);
  } catch (e) {
    console.error('Failed to invalidate caches:', e);
  }
  try {
    await env.NAV_AUTH.delete('settings_cache');
  } catch (e) {
    console.error('Failed to clear settings_cache:', e);
  }
}

// ---------- 工具定义 ----------
// 统一转发为项目1 注册表使用的 (args, env) 调用约定。

const adapt = (fn) => (args, env) => fn(env, args);

export const P2_MCP_TOOLS = [
  {
    name: 'nav_list_sites',
    description: '列出导航站的所有网址书签，支持按分类名、分类ID或关键词筛选，支持分页。当用户想查看现有网址时使用。',
    inputSchema: {
      type: 'object',
      properties: {
        catalog: { type: 'string', description: '按分类名称筛选' },
        catalogId: { type: 'string', description: '按分类ID筛选' },
        keyword: { type: 'string', description: '按名称/URL/描述关键词搜索' },
        page: { type: 'integer', description: '页码，从1开始' },
        pageSize: { type: 'integer', description: '每页条数，最大200' },
      },
    },
    handler: adapt(nav_list_sites),
  },
  {
    name: 'nav_add_site',
    description: '向导航站新增一个网址书签。当用户说添加/收录某个网站到导航时使用。URL 必须是 http/https；catelogId 需先用 nav_list_categories 获取。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '网站名称' },
        url: { type: 'string', description: '完整 URL，含 http/https' },
        catelogId: { type: 'integer', description: '分类ID' },
        logo: { type: 'string', description: '图标地址，可选' },
        desc: { type: 'string', description: '网站描述，可选' },
        sort_order: { type: 'number', description: '排序值，越小越靠前' },
        is_private: { type: 'boolean', description: '是否私密' },
      },
      required: ['name', 'url', 'catelogId'],
    },
    handler: adapt(nav_add_site),
  },
  {
    name: 'nav_update_site',
    description: '修改一个已存在的网址书签。当用户说修改/更新某个网站的名称、网址、描述或分类时使用。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: '书签ID' },
        name: { type: 'string' },
        url: { type: 'string' },
        catelogId: { type: 'integer', description: '分类ID' },
        logo: { type: 'string' },
        desc: { type: 'string' },
        sort_order: { type: 'number' },
        is_private: { type: 'boolean' },
      },
      required: ['id'],
    },
    handler: adapt(nav_update_site),
  },
  {
    name: 'nav_delete_site',
    description: '从导航站删除一个网址书签。需要书签ID。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', description: '书签ID' } },
      required: ['id'],
    },
    handler: adapt(nav_delete_site),
  },
  {
    name: 'nav_list_categories',
    description: '列出导航站的所有分类（含ID）。添加或修改网址前应先调用它拿到 catelogId。',
    inputSchema: { type: 'object', properties: {} },
    handler: adapt(nav_list_categories),
  },
  {
    name: 'nav_add_category',
    description: '新建一个分类。当用户说新增一个分类/分组时使用。',
    inputSchema: {
      type: 'object',
      properties: {
        catelog: { type: 'string', description: '分类名称' },
        parent_id: { type: 'integer', description: '父分类ID，顶层为0' },
        sort_order: { type: 'number', description: '排序值' },
        is_private: { type: 'boolean', description: '是否私密' },
      },
      required: ['catelog'],
    },
    handler: adapt(nav_add_category),
  },
  {
    name: 'nav_delete_category',
    description: '删除一个分类。分类下存在书签或子分类时会被拒绝，需先清空。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', description: '分类ID' } },
      required: ['id'],
    },
    handler: adapt(nav_delete_category),
  },
  {
    name: 'nav_get_settings',
    description: '读取导航站设置，如站点名称、副标题、页脚文案、主题色、壁纸等。敏感键（apiKey 等）不会返回。',
    inputSchema: { type: 'object', properties: {} },
    handler: adapt(nav_get_settings),
  },
  {
    name: 'nav_update_settings',
    description: '修改导航站设置。传入要修改的键值对，如 SITE_NAME、FOOTER_TEXT。敏感键会被拒绝。',
    inputSchema: {
      type: 'object',
      properties: {
        settings: { type: 'object', description: '要修改的设置键值对' },
      },
      required: ['settings'],
    },
    handler: adapt(nav_update_settings),
  },
  {
    name: 'nav_clear_cache',
    description: '刷新导航站首页缓存。当修改后前台未立即更新时使用。',
    inputSchema: { type: 'object', properties: {} },
    handler: adapt(nav_clear_cache),
  },
  {
    name: 'nav_export_sites',
    description: '导出全部网址书签与分类数据（JSON）。',
    inputSchema: { type: 'object', properties: {} },
    handler: adapt(nav_export_sites),
  },
];
