import test from 'node:test';
import assert from 'node:assert/strict';

import { onRequestGet, onRequestPost } from '../functions/mcp.js';

if (!globalThis.crypto.subtle.timingSafeEqual) {
  globalThis.crypto.subtle.timingSafeEqual = (left, right) => {
    if (left.byteLength !== right.byteLength) return false;
    let diff = 0;
    for (let i = 0; i < left.byteLength; i += 1) {
      diff |= left[i] ^ right[i];
    }
    return diff === 0;
  };
}

const API_KEY = 'test-mcp-api-key-0123456789';

const rawPost = onRequestPost;

function createKv(initialEntries = {}) {
  const store = new Map(Object.entries(initialEntries));
  return {
    store,
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

// 最小 D1 mock：按 SQL 里出现的表名返回预置行
// COUNT(*) 查询返回 rows.counts[table]，没有配置时按行数算
function createDb(rows = {}) {
  const calls = { prepared: [], batch: [] };
  const counts = rows.counts || {};

  const exec = async (sql) => {
    const table = tableOf(sql);
    // 只有「整个查询就是计数」才算聚合：SELECT 后紧跟 COUNT，且没有子查询括号
    const isPureCount =
      /^\s*SELECT\s+COUNT\s*\(\s*\*\s*\)/i.test(sql) && !sql.includes('FROM (');
    if (isPureCount) {
      const n = counts[table] !== undefined ? counts[table] : (rows[table] || []).length;
      return [{ n, total: n }];
    }
    return rows[table] || [];
  };

  const makeStmt = (sql, values) => ({
    sql,
    values,
    bind(...v) {
      return makeStmt(sql, v);
    },
    async all() {
      return { results: await exec(sql) };
    },
    async first() {
      const list = await exec(sql);
      return list[0] ?? null;
    },
    async run() {
      calls.prepared.push(sql);
      return { success: true, meta: { last_row_id: 999 } };
    },
  });

  return {
    calls,
    prepare(sql) {
      return makeStmt(sql, []);
    },
    async batch(stmts) {
      calls.batch.push(stmts.map((s) => s.sql));
      return [];
    },
  };
}

// 取 SQL 的主表名：最后一个 FROM 才是主查询（前面的 FROM 常出现在子查询里）
function tableOf(sql) {
  const matches = [...sql.matchAll(/FROM\s+([a-z_]+)/gi)].map((m) => m[1]);
  return matches.length ? matches[matches.length - 1] : '';
}

function rpcRequest(body, { auth = `Bearer ${API_KEY}` } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = auth;
  return new Request('https://example.com/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function parseToolPayload(response) {
  return JSON.parse(response._payload);
}

async function callTool(env, name, args = {}) {
  const response = await postWithBody({
    request: rpcRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    env,
  });
  const rpc = parseToolPayload(response);
  return { rpc, payload: JSON.parse(rpc.result.content[0].text) };
}

// onRequestPost 返回 new Response(...)，body 只能读一次。
// 克隆一份再读，原 response 保持可用。
async function postWithBody(context) {
  const response = await rawPost(context);
  response._payload = await response.clone().text();
  return response;
}

// ---------- 鉴权 ----------

test('POST /mcp rejects a request without a Bearer token', async () => {
  const response = await rawPost({
    request: rpcRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { auth: null }),
    env: { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: createDb() },
  });
  assert.equal(response.status, 401);
});

test('POST /mcp rejects a wrong Bearer token', async () => {
  const response = await rawPost({
    request: rpcRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { auth: 'Bearer wrong-key' }),
    env: { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: createDb() },
  });
  assert.equal(response.status, 401);
});

test('POST /mcp rejects the request when mcp_api_key is absent from KV', async () => {
  const response = await rawPost({
    request: rpcRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    env: { NAV_AUTH: createKv(), NAV_DB: createDb() },
  });
  assert.equal(response.status, 401);
});

test('GET /mcp returns service info when the token is valid', async () => {
  const response = await onRequestGet({
    request: new Request('https://example.com/mcp', {
      headers: { Authorization: `Bearer ${API_KEY}` },
    }),
    env: { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: createDb() },
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.name, 'iori-nav-mcp');
  assert.equal(body.protocolVersion, '2025-06-18');
  assert.equal(body.tools.length, 18);
});

// ---------- 协议 ----------

test('initialize reports the server info and tool capability', async () => {
  const response = await postWithBody({
    request: rpcRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    }),
    env: { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: createDb() },
  });
  const rpc = parseToolPayload(response);
  assert.equal(rpc.result.protocolVersion, '2025-06-18');
  assert.equal(rpc.result.serverInfo.name, 'iori-nav-mcp');
  assert.equal(rpc.result.capabilities.tools.listChanged, false);
});

test('tools/list exposes exactly the 18 navigation tools', async () => {
  const response = await postWithBody({
    request: rpcRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    env: { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: createDb() },
  });
  const rpc = parseToolPayload(response);
  const names = rpc.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'nav_add_category',
    'nav_add_site',
    'nav_clear_cache',
    'nav_create_bookmark',
    'nav_create_category',
    'nav_delete_bookmark',
    'nav_delete_category',
    'nav_delete_site',
    'nav_export_sites',
    'nav_get_settings',
    'nav_list_bookmarks',
    'nav_list_categories',
    'nav_list_sites',
    'nav_refresh_cache',
    'nav_update_bookmark',
    'nav_update_category',
    'nav_update_settings',
    'nav_update_site',
  ]);
});

test('an unknown method returns a JSON-RPC error', async () => {
  const response = await postWithBody({
    request: rpcRequest({ jsonrpc: '2.0', id: 1, method: 'no/such/method' }),
    env: { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: createDb() },
  });
  const rpc = parseToolPayload(response);
  assert.equal(rpc.error.code, -32601);
});

// ---------- 工具行为 ----------

test('nav_list_categories returns categories with their site counts', async () => {
  const db = createDb({
    category: [
      { id: 1, catelog: '游戏', sort_order: 10, parent_id: 0, is_private: 0, site_count: 20 },
      { id: 2, catelog: '网络技术 · 软件代码', sort_order: 20, parent_id: 0, is_private: 0, site_count: 10 },
    ],
  });
  const { payload } = await callTool({ NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: db }, 'nav_list_categories');
  assert.equal(payload.code, 200);
  assert.equal(payload.total, 2);
  assert.equal(payload.data[0].catelog, '游戏');
  assert.equal(payload.data[0].site_count, 20);
});

test('nav_list_sites paginates and reports the total count', async () => {
  const db = createDb({
    sites: [{ id: 31, name: 'Reddit', url: 'https://www.reddit.com', catelog_id: 3, catelog_name: '论坛社区' }],
  });
  const { payload } = await callTool(
    { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: db },
    'nav_list_sites',
    { page: 1, pageSize: 10 }
  );
  assert.equal(payload.code, 200);
  assert.equal(payload.page, 1);
  assert.equal(payload.pageSize, 10);
  assert.equal(payload.data[0].name, 'Reddit');
});

test('nav_add_site rejects a URL without an http/https scheme', async () => {
  const { rpc } = await callTool(
    { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: createDb() },
    'nav_add_site',
    { name: '示例', url: 'ftp://example.com', catelogId: 1 }
  );
  assert.equal(rpc.result.isError, true);
  const payload = JSON.parse(rpc.result.content[0].text);
  assert.equal(payload.code, 400);
});

test('nav_add_site rejects a missing name', async () => {
  const { rpc } = await callTool(
    { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: createDb() },
    'nav_add_site',
    { name: '   ', url: 'https://example.com', catelogId: 1 }
  );
  assert.equal(rpc.result.isError, true);
  const payload = JSON.parse(rpc.result.content[0].text);
  assert.equal(payload.code, 400);
});

test('nav_add_site rejects an unknown category id', async () => {
  const db = createDb({ category: [] });
  const { rpc } = await callTool(
    { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: db },
    'nav_add_site',
    { name: '示例', url: 'https://example.com', catelogId: 999 }
  );
  assert.equal(rpc.result.isError, true);
  const payload = JSON.parse(rpc.result.content[0].text);
  assert.equal(payload.code, 404);
});

test('nav_delete_category refuses to delete a category that still holds sites', async () => {
  const db = createDb({
    category: [{ id: 1, catelog: '游戏' }],
    sites: [{ id: 1 }],
  });
  const { rpc } = await callTool(
    { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: db },
    'nav_delete_category',
    { id: 1 }
  );
  assert.equal(rpc.result.isError, true);
  const payload = JSON.parse(rpc.result.content[0].text);
  assert.equal(payload.code, 400);
  assert.match(payload.message, /书签/);
});

test('nav_get_settings filters out sensitive keys', async () => {
  const db = createDb({
    settings: [
      { key: 'SITE_NAME', value: '灰色轨迹' },
      { key: 'openai_api_key', value: 'sk-secret' },
      { key: 'gemini_apiKey', value: 'secret' },
    ],
  });
  const { payload } = await callTool(
    { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: db },
    'nav_get_settings'
  );
  assert.equal(payload.code, 200);
  assert.equal(payload.data.SITE_NAME, '灰色轨迹');
  assert.equal('openai_api_key' in payload.data, false);
  assert.equal('gemini_apiKey' in payload.data, false);
});

test('nav_update_settings refuses to write a sensitive key', async () => {
  const db = createDb({ settings: [] });
  const { rpc } = await callTool(
    { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: db },
    'nav_update_settings',
    { settings: { openai_api_key: 'sk-evil' } }
  );
  assert.equal(rpc.result.isError, true);
  const payload = JSON.parse(rpc.result.content[0].text);
  assert.equal(payload.code, 400);
});

test('nav_update_settings rejects a non-object settings argument', async () => {
  const db = createDb({ settings: [] });
  const { rpc } = await callTool(
    { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: db },
    'nav_update_settings',
    { settings: 'oops' }
  );
  assert.equal(rpc.result.isError, true);
});

test('nav_export_sites returns categories and sites with an export timestamp', async () => {
  const db = createDb({
    category: [{ id: 1, catelog: '游戏' }],
    sites: [{ id: 1, name: 'Steam', url: 'https://store.steampowered.com' }],
  });
  const { payload } = await callTool(
    { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: db },
    'nav_export_sites'
  );
  assert.equal(payload.code, 200);
  assert.equal(payload.categories.length, 1);
  assert.equal(payload.sites.length, 1);
  assert.ok(payload.exported_at);
});

test('an unknown tool returns an error result instead of throwing', async () => {
  const { rpc } = await callTool(
    { NAV_AUTH: createKv({ mcp_api_key: API_KEY }), NAV_DB: createDb() },
    'nav_not_exist'
  );
  assert.equal(rpc.result.isError, true);
});
