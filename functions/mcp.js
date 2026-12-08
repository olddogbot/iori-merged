// functions/mcp.js
// MCP (Model Context Protocol) 端点：GET/POST /mcp，Streamable HTTP，无状态。
// 认证：Authorization: Bearer <mcp_api_key 或 mcp_auth_token>（令牌在后台「设置 → MCP」查看或重置）。
// 实现拆分在 ./lib/mcp-server（协议层）与 ./lib/mcp-tools*（工具实现）。

import { handleMcpGet, handleMcpPost } from './lib/mcp-server';

export async function onRequestPost(context) {
  const { request, env } = context;
  return handleMcpPost(request, env);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  return handleMcpGet(request, env);
}

export async function onRequestDelete() {
  return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
}
