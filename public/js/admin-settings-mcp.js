// public/js/admin-settings-mcp.js
// 后台「设置 → MCP」面板：实时展示 MCP 端点、令牌、工具清单与调用日志。
(function () {
  const ns = window.AdminSettings = window.AdminSettings || {};

  const state = {
    data: null,
    tokenVisible: false,
    refreshTimer: null,
    loading: false,
  };

  function el(id) {
    return document.getElementById(id);
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      window.showMessage(`${label}已复制`, 'success');
    } catch (e) {
      window.showMessage('复制失败，请手动选择复制', 'error');
    }
  }

  function setTokenVisibility(visible) {
    state.tokenVisible = visible;
    const input = el('mcpTokenInput');
    const btn = el('mcpToggleTokenBtn');
    if (input) input.type = visible ? 'text' : 'password';
    if (btn) btn.textContent = visible ? '隐藏' : '显示';
  }

  function renderTools(tools) {
    const list = el('mcpToolsList');
    const count = el('mcpToolCount');
    if (!list) return;

    list.innerHTML = '';
    (tools || []).forEach(tool => {
      const row = document.createElement('div');
      row.className = 'flex gap-2 items-start';
      const name = document.createElement('code');
      name.className = 'font-mono text-gray-900 shrink-0';
      name.textContent = tool.name;
      const desc = document.createElement('span');
      desc.className = 'text-gray-500';
      desc.textContent = tool.description || '';
      row.appendChild(name);
      row.appendChild(desc);
      list.appendChild(row);
    });
    if (count) count.textContent = `（${(tools || []).length} 个）`;
  }

  function renderLog(recent, logError) {
    const body = el('mcpLogBody');
    if (!body) return;

    body.innerHTML = '';
    if (logError) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'p-2 text-red-500';
      td.textContent = `日志表不可用：${logError}`;
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }

    if (!recent || recent.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'p-2 text-gray-400';
      td.textContent = '暂无调用记录';
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }

    recent.forEach(item => {
      const tr = document.createElement('tr');
      const cells = [
        item.create_time || '',
        item.tool || '',
        item.status || '',
        item.duration_ms === null || item.duration_ms === undefined ? '' : `${item.duration_ms} ms`,
        item.client || '',
      ];
      cells.forEach((value, index) => {
        const td = document.createElement('td');
        td.className = 'p-1 border-b border-gray-100 align-top';
        if (index === 2) {
          td.className += item.status === 'ok' ? ' text-green-600' : ' text-red-500';
        }
        if (index === 1) td.className += ' font-mono';
        if (index === 4) td.className += ' text-gray-400 break-all';
        td.textContent = value;
        tr.appendChild(td);
      });
      body.appendChild(tr);
    });
  }

  function render(data) {
    state.data = data;

    const endpointInput = el('mcpEndpointInput');
    if (endpointInput) endpointInput.value = data.endpoint || '';

    const tokenInput = el('mcpTokenInput');
    if (tokenInput) {
      tokenInput.value = data.token || '';
      tokenInput.type = state.tokenVisible ? 'text' : 'password';
    }

    const enabledToggle = el('mcpEnabledToggle');
    if (enabledToggle) enabledToggle.checked = Boolean(data.enabled);

    const badge = el('mcpStatusBadge');
    if (badge) {
      const server = data.server || {};
      badge.textContent = data.enabled
        ? `● 已启用 · ${server.name || 'iori-nav'} ${server.version || ''} · MCP ${server.protocolVersion || ''}`
        : '● 已停用';
      badge.className = data.enabled ? 'text-xs text-green-600' : 'text-xs text-red-500';
    }

    const configPre = el('mcpClientConfig');
    if (configPre) configPre.textContent = JSON.stringify(data.clientConfig || {}, null, 2);

    renderTools(data.tools);
    renderLog(data.recent, data.logError);
  }

  async function fetchConfig() {
    if (state.loading) return state.data;
    state.loading = true;
    try {
      const res = await fetch('/api/mcp/config');
      const data = await res.json();
      if (data.code !== 200 || !data.data) {
        throw new Error(data.message || '加载失败');
      }
      render(data.data);
      return data.data;
    } finally {
      state.loading = false;
    }
  }

  async function postAction(payload) {
    const res = await fetch('/api/mcp/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (data.code !== 200) throw new Error(data.message || '操作失败');
    return data;
  }

  function isPanelActive() {
    const panel = el('mcp-settings');
    const modal = el('settingsModal');
    return Boolean(panel && panel.classList.contains('active') && modal && modal.style.display === 'block');
  }

  function startAutoRefresh() {
    if (state.refreshTimer) return;
    state.refreshTimer = setInterval(() => {
      if (!isPanelActive()) return;
      fetchConfig().catch(err => console.warn('MCP auto refresh failed:', err));
    }, 5000);
  }

  function bindEvents() {
    el('mcpToggleTokenBtn')?.addEventListener('click', () => {
      setTokenVisibility(!state.tokenVisible);
    });

    el('mcpCopyTokenBtn')?.addEventListener('click', () => {
      const token = el('mcpTokenInput')?.value || '';
      if (token) copyText(token, '令牌');
    });

    el('mcpCopyEndpointBtn')?.addEventListener('click', () => {
      const endpoint = el('mcpEndpointInput')?.value || '';
      if (endpoint) copyText(endpoint, '端点');
    });

    el('mcpCopyClientConfigBtn')?.addEventListener('click', () => {
      const text = el('mcpClientConfig')?.textContent || '';
      if (text) copyText(text, '客户端配置');
    });

    el('mcpRegenerateTokenBtn')?.addEventListener('click', async () => {
      if (!confirm('重置后旧令牌立即失效，所有 MCP 客户端都需要更新配置。确定继续？')) return;
      try {
        const data = await postAction({ action: 'regenerate_token' });
        window.showMessage(data.message || '令牌已重置', 'success');
        await fetchConfig();
      } catch (e) {
        window.showMessage(`重置失败: ${e.message}`, 'error');
      }
    });

    el('mcpEnabledToggle')?.addEventListener('change', async (event) => {
      const enabled = event.target.checked;
      try {
        const data = await postAction({ action: 'set_enabled', enabled });
        window.showMessage(data.message || '已更新', 'success');
        await fetchConfig();
      } catch (e) {
        event.target.checked = !enabled;
        window.showMessage(`更新失败: ${e.message}`, 'error');
      }
    });

    el('mcpRefreshLogBtn')?.addEventListener('click', () => {
      fetchConfig().catch(e => window.showMessage(`刷新失败: ${e.message}`, 'error'));
    });

    el('mcpClearLogBtn')?.addEventListener('click', async () => {
      if (!confirm('确定清空 MCP 调用日志？')) return;
      try {
        const data = await postAction({ action: 'clear_log' });
        window.showMessage(data.message || '日志已清空', 'success');
        await fetchConfig();
      } catch (e) {
        window.showMessage(`清空失败: ${e.message}`, 'error');
      }
    });

    document.querySelector('.settings-tab-btn[data-tab="mcp-settings"]')?.addEventListener('click', () => {
      fetchConfig().catch(e => window.showMessage(`MCP 配置加载失败: ${e.message}`, 'error'));
      startAutoRefresh();
    });
  }

  function init() {
    if (!el('mcp-settings')) return false;
    bindEvents();
    startAutoRefresh();
    return true;
  }

  ns.mcp = { init, fetchConfig };
})();
