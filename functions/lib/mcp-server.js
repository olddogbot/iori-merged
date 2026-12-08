// functions/lib/mcp-server.js
// MCP (Model Context Protocol) 协议层：JSON-RPC 2.0 over Streamable HTTP（无状态）。
// 参考规范 2024-11-05 / 2025-03-26 / 2025-06-18：服务端对 POST 请求直接返回
// application/json 响应；不维护会话（不返回 Mcp-Session-Id），因此每次请求都校验
// Bearer Token，不依赖握手状态。
// 鉴权双键兼容：KV 的 mcp_api_key（项目2）与 mcp_auth_token（项目1）任一匹配即通过。

import { timingSafeEqual } from '../_middleware';
import { MCP_TOOLS } from './mcp-tools';
import { toolResult } from './mcp-tools-p2';

export const MCP_SERVER_NAME = 'iori-nav-mcp';
export const MCP_SERVER_VERSION = '1.0.0';
export const MCP_LATEST_PROTOCOL_VERSION = '2025-06-18';
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];

export const MCP_API_KEY_KEY = 'mcp_api_key';
export const MCP_AUTH_TOKEN_KEY = 'mcp_auth_token';
export const MCP_ENABLED_KEY = 'mcp_enabled';

const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_INTERNAL_ERROR = -32603;

const MAX_LOG_ROWS = 50;

export function generateMcpToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return 'iori_' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * 校验 MCP Bearer Token。兼容两个 KV 键：
 *   - mcp_api_key   （项目2，测试与线上 Composio 连接器使用）
 *   - mcp_auth_token（项目1，后台「设置 → MCP」生成）
 * 两个键都做恒定时间比较，任一匹配即通过；两个键都缺失时返回 false（调用方回 401）。
 */
export async function isMcpAuthorized(request, env) {
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;

  const provided = match[1].trim();
  if (!provided) return false;
  if (!env.NAV_AUTH || typeof env.NAV_AUTH.get !== 'function') return false;

  let matched = false;
  for (const key of [MCP_API_KEY_KEY, MCP_AUTH_TOKEN_KEY]) {
    let stored = null;
    try {
      stored = await env.NAV_AUTH.get(key);
    } catch (e) {
      console.error(`Failed to read ${key} from KV:`, e);
      continue;
    }
    // 无论是否已匹配都比较一次，保持两键路径的时序特征一致
    if (stored && timingSafeEqual(provided, stored)) matched = true;
  }
  return matched;
}

export async function isMcpEnabled(env) {
  const value = await env.NAV_AUTH.get(MCP_ENABLED_KEY);
  return value !== 'false';
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

async function recordMcpRequest(env, request, tool, status, durationMs) {
  try {
    // 日志表可能因旧部署尚未迁移而不存在：失败只记日志，不影响工具执行。
    const client = (request.headers.get('User-Agent') || '').slice(0, 120);
    await env.NAV_DB
      .prepare('INSERT INTO mcp_request_log (tool, status, duration_ms, client) VALUES (?, ?, ?, ?)')
      .bind(tool, status, durationMs, client)
      .run();
    await env.NAV_DB
      .prepare('DELETE FROM mcp_request_log WHERE id NOT IN (SELECT id FROM mcp_request_log ORDER BY id DESC LIMIT ?)')
      .bind(MAX_LOG_ROWS)
      .run();
  } catch (e) {
    console.warn('Failed to record MCP request:', e);
  }
}

async function handleToolCall(id, params, env, request) {
  const name = typeof params?.name === 'string' ? params.name : '';
  const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
    ? params.arguments
    : {};

  const tool = MCP_TOOLS.find(item => item.name === name);
  if (!tool) {
    // 未知工具按项目2 行为返回 isError 的工具结果（而非 JSON-RPC error）
    return jsonRpcResult(id, toolResult({ code: 404, message: `未知的工具：${name}` }, true));
  }

  const started = Date.now();
  let result;
  try {
    result = await tool.handler(args, env);
  } catch (e) {
    console.error(`MCP tool ${name} failed:`, e);
    result = toolResult({ code: 500, message: `工具执行失败：${e.message}` }, true);
  }

  // 工具实现可以返回已包络的 content 结果，也可以直接返回 JSON 载荷；统一补齐包络
  if (!result || !Array.isArray(result.content)) {
    result = toolResult(result);
  }

  await recordMcpRequest(env, request, name, result.isError ? 'error' : 'ok', Date.now() - started);
  return jsonRpcResult(id, result);
}

async function handleJsonRpcMessage(message, env, request) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    const id = message && typeof message === 'object' && 'id' in message ? message.id : null;
    return jsonRpcError(id, JSONRPC_INVALID_REQUEST, 'Invalid JSON-RPC request');
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const id = hasId ? message.id : null;
  const params = message.params && typeof message.params === 'object' ? message.params : {};

  try {
    switch (message.method) {
      case 'initialize': {
        const requested = params.protocolVersion;
        const protocolVersion = MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : MCP_LATEST_PROTOCOL_VERSION;
        const clientName = params.clientInfo?.name ? String(params.clientInfo.name).slice(0, 80) : 'unknown';
        return jsonRpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
          instructions: `iori-nav 书签导航站 MCP 服务（客户端：${clientName}）。可用工具涵盖分类与书签的增删改查、站点设置和缓存刷新。写操作前建议先调用 nav_list_categories 获取分类 ID。`,
        });
      }

      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null;

      case 'ping':
        return jsonRpcResult(id, {});

      case 'tools/list':
        return jsonRpcResult(id, {
          tools: MCP_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        });

      case 'tools/call':
        return await handleToolCall(id, params, env, request);

      case 'resources/list':
        return jsonRpcResult(id, { resources: [] });

      case 'prompts/list':
        return jsonRpcResult(id, { prompts: [] });

      default:
        // 未知通知按协议直接忽略；未知请求返回 Method not found。
        if (!hasId) return null;
        return jsonRpcError(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${message.method}`);
    }
  } catch (e) {
    console.error('MCP request failed:', e);
    if (!hasId) return null;
    return jsonRpcError(id, JSONRPC_INTERNAL_ERROR, `Internal error: ${e.message}`);
  }
}

/**
 * 处理 POST /mcp。支持单条 JSON-RPC 消息与批量数组；
 * 只有通知时按规范返回 202 Accepted 空响应。
 */
export async function handleMcpPost(request, env) {
  // Origin 校验：MCP 规范要求服务端校验 Origin，防止 DNS rebinding 攻击。
  const origin = request.headers.get('Origin');
  if (origin) {
    let originHost = null;
    try { originHost = new URL(origin).host; } catch { originHost = null; }
    if (originHost !== new URL(request.url).host) {
      return new Response(JSON.stringify(jsonRpcError(null, JSONRPC_INVALID_REQUEST, 'Forbidden origin')), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  if (!(await isMcpAuthorized(request, env))) {
    return new Response(JSON.stringify(jsonRpcError(null, -32001, 'Unauthorized: missing or invalid bearer token')), {
      status: 401,
      headers: {
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer realm="iori-nav-mcp"',
      },
    });
  }

  if (!(await isMcpEnabled(env))) {
    return new Response(JSON.stringify(jsonRpcError(null, -32002, 'MCP is disabled by the administrator')), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return new Response(JSON.stringify(jsonRpcError(null, JSONRPC_PARSE_ERROR, 'Parse error')), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const isBatch = Array.isArray(payload);
  const messages = isBatch ? payload : [payload];
  if (messages.length === 0) {
    return new Response(JSON.stringify(jsonRpcError(null, JSONRPC_INVALID_REQUEST, 'Empty batch')), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const responses = [];
  for (const message of messages) {
    const response = await handleJsonRpcMessage(message, env, request);
    if (response) responses.push(response);
  }

  if (responses.length === 0) {
    return new Response(null, { status: 202 });
  }

  return new Response(JSON.stringify(isBatch ? responses : responses[0]), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * GET /mcp：返回服务信息与工具清单（响应形状对齐项目2：name / protocolVersion / tools）。
 * 与 POST 相同做 Bearer 鉴权与 mcp_enabled 开关校验。
 */
export async function handleMcpGet(request, env) {
  if (!(await isMcpAuthorized(request, env))) {
    return new Response(JSON.stringify(jsonRpcError(null, -32001, 'Unauthorized: missing or invalid bearer token')), {
      status: 401,
      headers: {
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer realm="iori-nav-mcp"',
      },
    });
  }

  if (!(await isMcpEnabled(env))) {
    return new Response(JSON.stringify(jsonRpcError(null, -32002, 'MCP is disabled by the administrator')), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const body = {
    name: MCP_SERVER_NAME,
    version: MCP_SERVER_VERSION,
    protocolVersion: MCP_LATEST_PROTOCOL_VERSION,
    transport: 'streamable-http',
    endpoint: '/mcp',
    auth: 'Authorization: Bearer <mcp_api_key 或 mcp_auth_token>',
    instructions: 'iori-nav 书签导航站 MCP：书签增删改查、分类管理、站点设置与缓存刷新。写操作前建议先 nav_list_categories 拿分类 ID。',
    tools: MCP_TOOLS.map(t => t.name),
  };
  return new Response(JSON.stringify(body, null, 2), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
