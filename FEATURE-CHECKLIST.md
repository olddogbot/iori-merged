# P1 × P2 功能核对清单（合并后逐项确认）

> 依据：`git diff 43f67ea efc5456`（项目 2 增量）与 `git diff 43f67ea 29cf5ee`（项目 1 增量）。
> 图例：✅ = 合并后已具备（测试/冒烟确认）；🔲 = 待确认；⚠ = 有差异说明。

## 一、导航站核心（两项目共有，公共祖先 43f67ea 以来均有改动，取并集）

| 功能 | 项目 2 侧改动 | 项目 1 侧改动 | 合并后 |
| --- | --- | --- | --- |
| 书签/分类 CRUD API | `functions/api/categories/[id].js`、`functions/api/config/[id].js` 等 | 无 | 🔲 |
| 校验器 `functions/lib/validators.js` | 修改过（P2 增量） | 无 | ⚠ 取 P2 版（较新） |
| Schema 迁移 `functions/lib/schema-migration.js` | 修改过（自检 + v12） | 无 | ⚠ 取 P2 版，v13 合并两类表 |
| 管理登录 `functions/admin/login.js` | 修改过 | 修改过（自动合并成功） | 🔲 |
| 后台设置页 | 增「同步」面板 | 增「MCP」面板 | ✅ 双面板并存（index.html 冲突已解决） |
| 后台设置逻辑 `admin-settings.js` | 改初始化（sync） | 改初始化（mcp） | ✅ 双初始化并存（冲突已解决） |
| 首页/公开配置/导入导出/备份 WebDAV/AI 聊天/配色/壁纸 | 小改 | 无 | 🔲 |

## 二、项目 2 独有功能（合并基底 = P2 树，天然全部保留）

| 功能 | 载体 | 合并后 |
| --- | --- | --- |
| Chrome 扩展（书签树/后台/选项页） | `extension/`（background.js、bookmark-tree.js、sync-*.js、update-check.js 等） | 🔲 |
| 扩展构建/发布 | `scripts/build-extension.js`、`.github/workflows/extension-release.yml`、`public/downloads/iori-nav-chrome.zip` | 🔲 |
| 扩展更新检查 | `extension/update-check.js`、`public/downloads/iori-nav-extension.json` | 🔲 |
| 书签同步 API | `functions/api/sync/bookmarks.js`、`functions/api/sync/connections.js` | 🔲 |
| 书签同步引擎（两路同步/冲突合并/多文件夹/恢复/吊销） | `functions/lib/bookmark-sync-*.js`（13 个模块） | 🔲 |
| 同步鉴权/删除守卫/读取范围 | `bookmark-sync-auth.js`、`bookmark-sync-delete-guard.js`、`bookmark-sync-read-scope.js` | 🔲 |
| 隐私守护 `privacy-guard.js` | `functions/lib/privacy-guard.js` | 🔲 |
| 同步后台面板 | `public/js/admin-settings-sync.js` | ✅ 已引入（冲突解决确认） |
| MCP 单文件工具集（nav_*_site 系 11 工具、`mcp_api_key` 鉴权） | `functions/mcp.js`（并入 `lib/mcp-tools-p2.js`） | 🔲（子代理进行中） |

## 三、项目 1 独有功能（需移植/融合）

| 功能 | 载体 | 合并后 |
| --- | --- | --- |
| MCP 模块化协议层（JSON-RPC 分发、`mcp_enabled` 开关） | `functions/lib/mcp-server.js` | 🔲（子代理进行中） |
| MCP 工具集（nav_*_bookmark 系 7 个独有名称、父分类/环检测/URL 查重/favicon/隐私继承） | `functions/lib/mcp-tools.js` | 🔲（子代理进行中） |
| MCP 请求日志（`mcp_request_log` 表） | `functions/lib/mcp-server.js` recordMcpRequest + `constants.js` DDL | ✅ DDL 已并入 v13；🔲 日志功能待测试 |
| MCP 后台面板（实时日志展示） | `public/js/admin-settings-mcp.js` | ✅ 已引入（冲突解决确认） |
| MCP 配置 API | `functions/api/mcp/config.js` | ✅ 已并入；🔲 待测试 |
| `nav_update_category`（改分类，P2 无此能力） | `functions/lib/mcp-tools.js` | 🔲（子代理进行中） |
| `mcp_auth_token` 鉴权（KV） | `functions/lib/mcp-server.js` | 🔲（子代理进行中，双键兼容） |

## 四、测试资产（合并后应全部存在并通过）

| 测试域 | 数量 | 来源 | 合并后 |
| --- | --- | --- | --- |
| bookmark-sync-* | 17 | P2 | 🔲 |
| chrome-sync / extension-update | 2 | P2 | 🔲 |
| mcp.test.mjs（验收契约） | 1 | P2 | 🔲（适配并集后应全绿） |
| privacy-guard / category-cycle-guard / schema-migration-selfcheck | 3 | P2 | 🔲 |
| 其余（admin-*、api-*、home-*、renderers、validators 等） | 30+ | 公共+P2 | 🔲 |

## 五、合并特有项

| 项 | 状态 |
| --- | --- |
| `SCHEMA_VERSION = 'v13'` / `PREVIOUS = 'v12'`（任一旧部署只跑一次幂等补齐） | ✅ 已定稿 |
| `schema.sql` 与 `constants.js` DB_SCHEMA 并集一致 | ✅ 已核对 |
| 合并版专属 `wrangler.toml`（占位 ID，防误写原项目资源） | ✅ 已写入 |
| MCP 工具并集 18 个（4 同名取 P2 + 7 P2 独有 + 7 P1 独有） | 🔲（子代理进行中） |
| 回滚保障（P1/P2 原目录未动 + 备份 zip + git 锚点） | ✅ 见 MERGE-NOTES 第 7 节 |
