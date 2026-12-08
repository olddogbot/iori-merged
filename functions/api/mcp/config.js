// functions/api/mcp/config.js
// 后台 MCP 配置接口：查看 / 重置令牌、启停 MCP、清空调用日志。
// 仅管理员会话可访问；POST 走 _middleware 的 CSRF 校验。

import { isAdminAuthenticated, errorResponse, jsonResponse } from '../../_middleware';
import {
  MCP_AUTH_TOKEN_KEY,
  MCP_ENABLED_KEY,
  MCP_LATEST_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  generateMcpToken,
} from '../../lib/mcp-server';
import { MCP_TOOLS } from '../../lib/mcp-tools';

async function getOrCreateToken(env) {
  let token = await env.NAV_AUTH.get(MCP_AUTH_TOKEN_KEY);
  if (!token) {
    token = generateMcpToken();
    await env.NAV_AUTH.put(MCP_AUTH_TOKEN_KEY, token);
  }
  return token;
}

export async function onRequestGet(context) {
  const { request, env } = context;

  if (!(await isAdminAuthenticated(request, env))) {
    return errorResponse('Unauthorized', 401);
  }

  try {
    const url = new URL(request.url);
    const token = await getOrCreateToken(env);
    const enabled = (await env.NAV_AUTH.get(MCP_ENABLED_KEY)) !== 'false';

    let recent = [];
    let logError = null;
    try {
      const { results } = await env.NAV_DB.prepare(
        'SELECT id, tool, status, duration_ms, client, create_time FROM mcp_request_log ORDER BY id DESC LIMIT 20'
      ).all();
      recent = results;
    } catch (e) {
      logError = e.message;
    }

    const endpoint = `${url.origin}/mcp`;
    const clientConfig = {
      mcpServers: {
        'iori-nav': {
          type: 'streamable-http',
          url: endpoint,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    };

    return jsonResponse({
      code: 200,
      data: {
        server: {
          name: MCP_SERVER_NAME,
          version: MCP_SERVER_VERSION,
          protocolVersion: MCP_LATEST_PROTOCOL_VERSION,
          supportedProtocolVersions: MCP_SUPPORTED_PROTOCOL_VERSIONS,
        },
        endpoint,
        token,
        enabled,
        transport: 'Streamable HTTP (POST /mcp, stateless)',
        storage: {
          binding: 'NAV_AUTH (KV)',
          tokenKey: MCP_AUTH_TOKEN_KEY,
          enabledKey: MCP_ENABLED_KEY,
        },
        tools: MCP_TOOLS.map(tool => ({ name: tool.name, description: tool.description })),
        recent,
        logError,
        clientConfig,
      },
    });
  } catch (e) {
    return errorResponse(`Failed to load MCP config: ${e.message}`, 500);
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!(await isAdminAuthenticated(request, env))) {
    return errorResponse('Unauthorized', 401);
  }

  try {
    const body = await request.json();
    const action = body?.action;

    if (action === 'regenerate_token') {
      const token = generateMcpToken();
      await env.NAV_AUTH.put(MCP_AUTH_TOKEN_KEY, token);
      return jsonResponse({ code: 200, message: 'MCP 令牌已重置', data: { token } });
    }

    if (action === 'set_enabled') {
      const enabled = body.enabled !== false;
      await env.NAV_AUTH.put(MCP_ENABLED_KEY, enabled ? 'true' : 'false');
      return jsonResponse({
        code: 200,
        message: enabled ? 'MCP 已启用' : 'MCP 已停用',
        data: { enabled },
      });
    }

    if (action === 'clear_log') {
      await env.NAV_DB.prepare('DELETE FROM mcp_request_log').run();
      return jsonResponse({ code: 200, message: 'MCP 调用日志已清空' });
    }

    return errorResponse('Unknown action', 400);
  } catch (e) {
    return errorResponse(`Failed to update MCP config: ${e.message}`, 500);
  }
}
