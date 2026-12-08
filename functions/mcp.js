// functions/mcp.js
// MCP (Model Context Protocol) 端点：POST /mcp，Streamable HTTP，无状态。
// 认证：Authorization: Bearer <mcp_auth_token>（令牌在后台「设置 → MCP」查看或重置）。

import { handleMcpGet, handleMcpPost } from './lib/mcp-server';

export async function onRequestPost(context) {
  const { request, env } = context;
  return handleMcpPost(request, env);
}

export async function onRequestGet() {
  return handleMcpGet();
}

export async function onRequestDelete() {
  return new Response(null, { status: 405, headers: { Allow: 'POST' } });
}
