// functions/lib/mcp-tools.js
// MCP 工具实现：分类 / 书签 / 设置 / 缓存。
// MCP 端点只对持有 Bearer Token 的管理员开放，因此这里等价于后台管理员权限，
// 直接复用后台 REST API 相同的校验、查重、私密继承与缓存失效逻辑。

import { markHomeCacheDirty, clearHomeCache, clearGraphCache, clearHomeCacheDirty } from '../_middleware';
import { SETTINGS_SCHEMA, getSettingsKeys, normalizeSettingValueForStorage } from './settings-parser';
import { buildFaviconUrl, escapeLikePattern, getUrlMatchCandidates, normalizeUrlForStorage } from './utils';
import {
  normalizeBookmarkDesc,
  normalizeBookmarkLogo,
  normalizeBookmarkName,
  normalizeBookmarkUrl,
  normalizeCategoryName,
} from './validators';

const DEFAULT_ICON_API = 'https://faviconsnap.com/api/favicon?url=';

function textResult(data) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: 'text', text }] };
}

function errorResult(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function toInt(value) {
  const num = parseInt(value, 10);
  return Number.isFinite(num) ? num : null;
}

async function getCategory(env, id) {
  return env.NAV_DB
    .prepare('SELECT id, catelog, sort_order, parent_id, is_private FROM category WHERE id = ?')
    .bind(id)
    .first();
}

async function wouldCreateCycle(env, categoryId, parentId) {
  let currentParent = Number(parentId);
  const visited = new Set([Number(categoryId)]);
  let depth = 0;
  while (currentParent !== 0 && depth++ < 20) {
    if (visited.has(currentParent)) return true;
    visited.add(currentParent);
    const row = await env.NAV_DB.prepare('SELECT parent_id FROM category WHERE id = ?').bind(currentParent).first();
    if (!row) break;
    currentParent = Number(row.parent_id) || 0;
  }
  return false;
}

function buildPrivateDescendantStatements(env, categoryId) {
  const descendantsCte = `
    WITH RECURSIVE descendants(id) AS (
      SELECT id FROM category WHERE id = ?
      UNION ALL
      SELECT c.id FROM category c
      INNER JOIN descendants d ON c.parent_id = d.id
    )
  `;

  return [
    env.NAV_DB.prepare(`
      ${descendantsCte}
      UPDATE category
      SET is_private = 1
      WHERE id IN (SELECT id FROM descendants)
    `).bind(categoryId),
    env.NAV_DB.prepare(`
      ${descendantsCte}
      UPDATE sites
      SET is_private = 1
      WHERE catelog_id IN (SELECT id FROM descendants)
    `).bind(categoryId),
  ];
}

// ---------------------------------------------------------------------------
// 分类
// ---------------------------------------------------------------------------

async function listCategories(args, env) {
  const includePrivate = args.include_private !== false;
  const { results } = await env.NAV_DB.prepare(`
    SELECT c.id, c.catelog, c.sort_order, c.parent_id, c.is_private, COUNT(s.id) AS site_count
    FROM category c
    LEFT JOIN sites s ON c.id = s.catelog_id
    ${includePrivate ? '' : 'WHERE c.is_private = 0'}
    GROUP BY c.id, c.catelog, c.sort_order, c.parent_id, c.is_private
    ORDER BY c.sort_order ASC, c.id ASC
  `).all();

  return textResult({ total: results.length, categories: results });
}

async function createCategory(args, env) {
  const nameResult = normalizeCategoryName(args.name);
  if (!nameResult.ok) return errorResult(nameResult.message);

  const parentId = args.parent_id === undefined || args.parent_id === null ? 0 : toInt(args.parent_id);
  if (parentId === null) return errorResult('parent_id 必须是整数');

  let parent = null;
  if (parentId !== 0) {
    parent = await getCategory(env, parentId);
    if (!parent) return errorResult('父分类不存在');
  }

  const duplicate = await env.NAV_DB
    .prepare('SELECT id FROM category WHERE catelog = ? AND parent_id = ?')
    .bind(nameResult.value, parentId)
    .first();
  if (duplicate) return errorResult('该分类名称在当前父分类下已存在');

  const sortOrder = args.sort_order === undefined ? 9999 : Number(args.sort_order);
  const normalizedSort = Number.isFinite(sortOrder) ? sortOrder : 9999;
  const isPrivate = parent?.is_private === 1 ? 1 : (args.is_private ? 1 : 0);

  const insert = await env.NAV_DB.prepare(
    'INSERT INTO category (catelog, sort_order, parent_id, is_private) VALUES (?, ?, ?, ?)'
  ).bind(nameResult.value, normalizedSort, parentId, isPrivate).run();

  await markHomeCacheDirty(env, isPrivate ? 'private' : 'all');

  return textResult({
    ok: true,
    id: insert.meta?.last_row_id ?? null,
    catelog: nameResult.value,
    parent_id: parentId,
    is_private: isPrivate,
    sort_order: normalizedSort,
  });
}

async function updateCategory(args, env) {
  const id = toInt(args.id);
  if (!id) return errorResult('id 必填且必须是整数');

  const existing = await getCategory(env, id);
  if (!existing) return errorResult('分类不存在');

  const nameResult = normalizeCategoryName(args.name === undefined ? existing.catelog : args.name);
  if (!nameResult.ok) return errorResult(nameResult.message);

  const parentId = args.parent_id === undefined ? Number(existing.parent_id) || 0 : toInt(args.parent_id);
  if (parentId === null) return errorResult('parent_id 必须是整数');
  if (parentId !== 0 && String(parentId) === String(id)) {
    return errorResult('分类不能设为自身的子分类');
  }

  let parent = null;
  if (parentId !== 0) {
    parent = await getCategory(env, parentId);
    if (!parent) return errorResult('父分类不存在');
    if (await wouldCreateCycle(env, id, parentId)) {
      return errorResult('不允许创建循环引用的分类层级');
    }
  }

  const duplicate = await env.NAV_DB
    .prepare('SELECT id FROM category WHERE catelog = ? AND parent_id = ? AND id != ?')
    .bind(nameResult.value, parentId, id)
    .first();
  if (duplicate) return errorResult('该分类名称在当前父分类下已存在');

  const rawSort = args.sort_order === undefined ? existing.sort_order : Number(args.sort_order);
  const sortOrder = Number.isFinite(rawSort) ? rawSort : 9999;
  const isPrivate = parent?.is_private === 1 ? 1 : (args.is_private === undefined ? (existing.is_private ? 1 : 0) : (args.is_private ? 1 : 0));

  const statements = [
    env.NAV_DB.prepare('UPDATE category SET catelog = ?, sort_order = ?, parent_id = ?, is_private = ? WHERE id = ?')
      .bind(nameResult.value, sortOrder, parentId, isPrivate, id),
    env.NAV_DB.prepare('UPDATE sites SET catelog_name = ? WHERE catelog_id = ?')
      .bind(nameResult.value, id),
  ];
  if (isPrivate === 1) {
    statements.push(...buildPrivateDescendantStatements(env, id));
  }

  await env.NAV_DB.batch(statements);
  await markHomeCacheDirty(env, 'all');

  return textResult({ ok: true, id, catelog: nameResult.value, parent_id: parentId, is_private: isPrivate, sort_order: sortOrder });
}

async function deleteCategory(args, env) {
  const id = toInt(args.id);
  if (!id) return errorResult('id 必填且必须是整数');

  const existing = await getCategory(env, id);
  if (!existing) return errorResult('分类不存在');

  const hasChildren = await env.NAV_DB.prepare('SELECT id FROM category WHERE parent_id = ? LIMIT 1').bind(id).first();
  if (hasChildren) return errorResult('无法删除：该分类包含子分类，请先删除或移动子分类');

  const hasSites = await env.NAV_DB.prepare('SELECT id FROM sites WHERE catelog_id = ? LIMIT 1').bind(id).first();
  if (hasSites) return errorResult('无法删除：该分类包含书签，请先删除或移动书签');

  await env.NAV_DB.prepare('DELETE FROM category WHERE id = ?').bind(id).run();
  await markHomeCacheDirty(env, 'all');

  return textResult({ ok: true, deleted_id: id, catelog: existing.catelog });
}

// ---------------------------------------------------------------------------
// 书签
// ---------------------------------------------------------------------------

async function listBookmarks(args, env) {
  const page = Math.max(1, toInt(args.page) || 1);
  const pageSize = Math.min(100, Math.max(1, toInt(args.page_size) || 20));
  const offset = (page - 1) * pageSize;

  let where = 'WHERE 1 = 1';
  const params = [];

  if (args.category_id !== undefined && args.category_id !== null && args.category_id !== '') {
    const categoryId = toInt(args.category_id);
    if (!categoryId) return errorResult('category_id 必须是整数');
    where += ' AND catelog_id = ?';
    params.push(categoryId);
  }

  const keyword = String(args.keyword || '').trim();
  if (keyword) {
    const escaped = escapeLikePattern(keyword);
    where += " AND (name LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\' OR catelog_name LIKE ? ESCAPE '\\' OR desc LIKE ? ESCAPE '\\')";
    params.push(`%${escaped}%`, `%${escaped}%`, `%${escaped}%`, `%${escaped}%`);
  }

  const [{ results }, countResult] = await Promise.all([
    env.NAV_DB.prepare(`SELECT * FROM sites ${where} ORDER BY sort_order ASC, id DESC LIMIT ? OFFSET ?`)
      .bind(...params, pageSize, offset).all(),
    env.NAV_DB.prepare(`SELECT COUNT(*) AS total FROM sites ${where}`).bind(...params).first(),
  ]);

  return textResult({ total: countResult?.total || 0, page, page_size: pageSize, items: results });
}

async function createBookmark(args, env) {
  const nameResult = normalizeBookmarkName(args.name);
  if (!nameResult.ok) return errorResult(nameResult.message);

  const urlResult = normalizeBookmarkUrl(args.url);
  if (!urlResult.ok) return errorResult(urlResult.message);
  const rawUrl = urlResult.value;
  const sanitizedUrl = normalizeUrlForStorage(rawUrl);
  if (!sanitizedUrl) return errorResult('URL 必须是合法的 http 或 https 地址');

  const categoryId = toInt(args.category_id);
  if (!categoryId) return errorResult('category_id 必填且必须是整数');
  const category = await getCategory(env, categoryId);
  if (!category) return errorResult('分类不存在');

  const logoResult = normalizeBookmarkLogo(args.logo, { nullIfEmpty: true });
  if (!logoResult.ok) return errorResult(logoResult.message);
  const descResult = normalizeBookmarkDesc(args.desc, { nullIfEmpty: true });
  if (!descResult.ok) return errorResult(descResult.message);

  const candidates = getUrlMatchCandidates(rawUrl);
  const placeholders = candidates.map(() => '?').join(',');
  const duplicate = await env.NAV_DB
    .prepare(`SELECT id FROM sites WHERE url IN (${placeholders})`)
    .bind(...candidates)
    .first();
  if (duplicate) return errorResult(`该 URL 已存在（书签 id: ${duplicate.id}），请勿重复添加`);

  const iconAPI = env.ICON_API || DEFAULT_ICON_API;
  const logo = buildFaviconUrl(sanitizedUrl, logoResult.value, iconAPI);
  const isPrivate = category.is_private === 1 ? 1 : (args.is_private ? 1 : 0);
  const rawSort = args.sort_order === undefined ? 9999 : Number(args.sort_order);
  const sortOrder = Number.isFinite(rawSort) ? rawSort : 9999;

  const insert = await env.NAV_DB.prepare(`
    INSERT INTO sites (name, url, logo, desc, catelog_id, catelog_name, sort_order, is_private)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(nameResult.value, sanitizedUrl, logo, descResult.value, categoryId, category.catelog, sortOrder, isPrivate).run();

  await markHomeCacheDirty(env, isPrivate ? 'private' : 'all');

  return textResult({
    ok: true,
    id: insert.meta?.last_row_id ?? null,
    name: nameResult.value,
    url: sanitizedUrl,
    logo,
    desc: descResult.value,
    category_id: categoryId,
    category_name: category.catelog,
    is_private: isPrivate,
    sort_order: sortOrder,
  });
}

async function updateBookmark(args, env) {
  const id = toInt(args.id);
  if (!id) return errorResult('id 必填且必须是整数');

  const existing = await env.NAV_DB.prepare('SELECT * FROM sites WHERE id = ?').bind(id).first();
  if (!existing) return errorResult('书签不存在');

  const nameResult = normalizeBookmarkName(args.name === undefined ? existing.name : args.name);
  if (!nameResult.ok) return errorResult(nameResult.message);

  const urlResult = normalizeBookmarkUrl(args.url === undefined ? existing.url : args.url);
  if (!urlResult.ok) return errorResult(urlResult.message);
  const rawUrl = urlResult.value;
  const sanitizedUrl = normalizeUrlForStorage(rawUrl);
  if (!sanitizedUrl) return errorResult('URL 必须是合法的 http 或 https 地址');

  const categoryId = args.category_id === undefined ? existing.catelog_id : toInt(args.category_id);
  if (!categoryId) return errorResult('category_id 必须是整数');
  const category = await getCategory(env, categoryId);
  if (!category) return errorResult('分类不存在');

  const logoResult = normalizeBookmarkLogo(args.logo === undefined ? existing.logo : args.logo, { nullIfEmpty: true });
  if (!logoResult.ok) return errorResult(logoResult.message);
  const descResult = normalizeBookmarkDesc(args.desc === undefined ? existing.desc : args.desc, { nullIfEmpty: true });
  if (!descResult.ok) return errorResult(descResult.message);

  const candidates = getUrlMatchCandidates(rawUrl);
  const placeholders = candidates.map(() => '?').join(',');
  const duplicate = await env.NAV_DB
    .prepare(`SELECT id FROM sites WHERE url IN (${placeholders}) AND id != ?`)
    .bind(...candidates, id)
    .first();
  if (duplicate) return errorResult(`该 URL 已被其他书签使用（id: ${duplicate.id}）`);

  const iconAPI = env.ICON_API || DEFAULT_ICON_API;
  const logo = buildFaviconUrl(sanitizedUrl, logoResult.value, iconAPI);
  const isPrivate = category.is_private === 1 ? 1 : (args.is_private === undefined ? (existing.is_private ? 1 : 0) : (args.is_private ? 1 : 0));
  const rawSort = args.sort_order === undefined ? existing.sort_order : Number(args.sort_order);
  const sortOrder = Number.isFinite(rawSort) ? rawSort : 9999;

  await env.NAV_DB.prepare(`
    UPDATE sites
    SET name = ?, url = ?, logo = ?, desc = ?, catelog_id = ?, catelog_name = ?, sort_order = ?, is_private = ?, update_time = CURRENT_TIMESTAMP
    WHERE id = ?
  `).bind(nameResult.value, sanitizedUrl, logo, descResult.value, categoryId, category.catelog, sortOrder, isPrivate, id).run();

  const dirtyScope = existing.is_private === 1 && isPrivate === 1 ? 'private' : 'all';
  await markHomeCacheDirty(env, dirtyScope);

  return textResult({
    ok: true,
    id,
    name: nameResult.value,
    url: sanitizedUrl,
    logo,
    desc: descResult.value,
    category_id: categoryId,
    category_name: category.catelog,
    is_private: isPrivate,
    sort_order: sortOrder,
  });
}

async function deleteBookmark(args, env) {
  const id = toInt(args.id);
  if (!id) return errorResult('id 必填且必须是整数');

  const existing = await env.NAV_DB.prepare('SELECT id, name, url, is_private FROM sites WHERE id = ?').bind(id).first();
  if (!existing) return errorResult('书签不存在');

  await env.NAV_DB.prepare('DELETE FROM sites WHERE id = ?').bind(id).run();
  await markHomeCacheDirty(env, existing.is_private ? 'private' : 'all');

  return textResult({ ok: true, deleted_id: id, name: existing.name, url: existing.url });
}

// ---------------------------------------------------------------------------
// 站点设置与缓存
// ---------------------------------------------------------------------------

async function getSettings(args, env) {
  const keys = getSettingsKeys();
  const placeholders = keys.map(() => '?').join(',');
  const { results } = await env.NAV_DB
    .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
    .bind(...keys)
    .all();

  const stored = {};
  for (const row of results) stored[row.key] = row.value;

  const effective = {};
  for (const key of keys) {
    effective[key] = stored[key] !== undefined ? stored[key] : SETTINGS_SCHEMA[key].default;
  }

  return textResult({ settings: effective, stored_keys: Object.keys(stored) });
}

async function updateSettings(args, env) {
  const input = args.settings;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return errorResult('settings 必须是对象，例如 {"home_site_name": "我的导航"}');
  }

  const allowed = new Set(getSettingsKeys());
  const entries = [];
  for (const [key, value] of Object.entries(input)) {
    if (!allowed.has(key)) {
      return errorResult(`不支持的设置项: ${key}。AI / WebDAV 密钥请到后台设置页修改。`);
    }
    const normalized = normalizeSettingValueForStorage(key, value);
    if (!normalized.ok) return errorResult(normalized.message);
    entries.push([key, normalized.value]);
  }

  if (entries.length > 0) {
    const stmt = env.NAV_DB.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    await env.NAV_DB.batch(entries.map(([key, value]) => stmt.bind(key, value)));
  }

  await env.NAV_AUTH.delete('settings_cache');
  await markHomeCacheDirty(env, 'all');

  return textResult({ ok: true, updated: entries.map(([key]) => key) });
}

async function refreshCache(args, env) {
  // 与后台「强制刷新」接口一致：先删 HTML 缓存，再清设置缓存并轮换版本，最后清 dirty 标记。
  await clearHomeCache(env, 'all');
  await env.NAV_AUTH.delete('settings_cache');
  await clearGraphCache(env, { throwOnError: true });
  await clearHomeCacheDirty(env, 'all');
  return textResult({ ok: true, message: '首页与设置缓存已刷新' });
}

// ---------------------------------------------------------------------------
// 工具注册表：tools/list 只暴露 name / description / inputSchema
// ---------------------------------------------------------------------------

export const MCP_TOOLS = [
  {
    name: 'nav_list_categories',
    description: '列出导航站的所有分类（id、名称、父分类、私密标记、书签数量）。增删改书签或分类前，先用它拿到分类 ID。',
    inputSchema: {
      type: 'object',
      properties: {
        include_private: { type: 'boolean', description: '是否包含私密分类，默认 true' },
      },
      additionalProperties: false,
    },
    handler: listCategories,
  },
  {
    name: 'nav_create_category',
    description: '新建一个分类，可指定父分类与私密属性。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '分类名称（必填，最长 80 字符）' },
        parent_id: { type: 'integer', description: '父分类 ID，0 或不填表示顶级分类' },
        is_private: { type: 'boolean', description: '是否私密分类（父分类私密时强制私密）' },
        sort_order: { type: 'integer', description: '排序值，越小越靠前，默认 9999' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    handler: createCategory,
  },
  {
    name: 'nav_update_category',
    description: '修改分类名称、父分类、私密属性或排序值（只传需要修改的字段）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: '分类 ID（必填）' },
        name: { type: 'string', description: '新的分类名称' },
        parent_id: { type: 'integer', description: '新的父分类 ID，0 表示顶级' },
        is_private: { type: 'boolean', description: '是否私密（设为私密会级联整个子树）' },
        sort_order: { type: 'integer', description: '新的排序值' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    handler: updateCategory,
  },
  {
    name: 'nav_delete_category',
    description: '删除一个空分类。分类下仍有子分类或书签时会拒绝删除。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: '分类 ID（必填）' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    handler: deleteCategory,
  },
  {
    name: 'nav_list_bookmarks',
    description: '分页列出书签，可按分类过滤或按关键词搜索（匹配名称、URL、分类名、描述）。',
    inputSchema: {
      type: 'object',
      properties: {
        category_id: { type: 'integer', description: '只列出该分类下的书签' },
        keyword: { type: 'string', description: '搜索关键词' },
        page: { type: 'integer', description: '页码，从 1 开始，默认 1' },
        page_size: { type: 'integer', description: '每页数量，默认 20，最大 100' },
      },
      additionalProperties: false,
    },
    handler: listBookmarks,
  },
  {
    name: 'nav_create_bookmark',
    description: '新增一个网页书签。URL 重复时会返回已有书签 ID。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '书签名称（必填）' },
        url: { type: 'string', description: '网页地址，必须带 http/https（必填）' },
        category_id: { type: 'integer', description: '所属分类 ID（必填，可先调用 nav_list_categories 查询）' },
        desc: { type: 'string', description: '描述' },
        logo: { type: 'string', description: '图标 URL，留空时按 ICON_API 自动生成' },
        is_private: { type: 'boolean', description: '是否私密书签（分类私密时强制私密）' },
        sort_order: { type: 'integer', description: '排序值，越小越靠前，默认 9999' },
      },
      required: ['name', 'url', 'category_id'],
      additionalProperties: false,
    },
    handler: createBookmark,
  },
  {
    name: 'nav_update_bookmark',
    description: '修改书签的名称、URL、所属分类、描述、图标、私密属性或排序值（只传需要修改的字段）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: '书签 ID（必填）' },
        name: { type: 'string', description: '新的名称' },
        url: { type: 'string', description: '新的 URL' },
        category_id: { type: 'integer', description: '移动到该分类' },
        desc: { type: 'string', description: '新的描述' },
        logo: { type: 'string', description: '新的图标 URL' },
        is_private: { type: 'boolean', description: '是否私密' },
        sort_order: { type: 'integer', description: '新的排序值' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    handler: updateBookmark,
  },
  {
    name: 'nav_delete_bookmark',
    description: '删除一个书签。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: '书签 ID（必填）' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    handler: deleteBookmark,
  },
  {
    name: 'nav_get_settings',
    description: '读取站点的布局与首页设置（站点名称、描述、页脚、卡片样式、壁纸来源等）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: getSettings,
  },
  {
    name: 'nav_update_settings',
    description: '更新站点的布局与首页设置。仅支持公开设置项，AI / WebDAV 密钥不通过 MCP 修改。',
    inputSchema: {
      type: 'object',
      properties: {
        settings: {
          type: 'object',
          description: '设置项键值对，例如 {"home_site_name": "我的导航", "layout_card_style": "style2"}',
          additionalProperties: true,
        },
      },
      required: ['settings'],
      additionalProperties: false,
    },
    handler: updateSettings,
  },
  {
    name: 'nav_refresh_cache',
    description: '强制刷新首页与设置缓存（修改数据后需要立即生效时使用）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: refreshCache,
  },
];
