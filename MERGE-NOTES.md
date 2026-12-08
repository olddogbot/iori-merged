# iori-merged 合并说明（MERGE-NOTES）

> 合并日期：2026-12-08
> 合并目标：把两个 iori-nav 项目合并为一套代码，功能全保留、原项目可随时回滚。

## 1. 合并来源与锚点

| 角色 | 路径 | 说明 | git 锚点 |
| --- | --- | --- | --- |
| 项目 1（P1，模块化版） | `C:\Users\admin\Documents\默认项目\iori-nav` | GitHub `olddogbot/iori-nav.copy` 的本地源码 | tag `savepoint-2026-12-08`（commit `29cf5ee`）、`pre-merge-2026-12-08` |
| 项目 2（P2，单文件 MCP 版） | `C:\Users\admin\WorkBuddy\2026-12-07-20-38-58\iori-new\src` | 线上 `iori-nav-b57.pages.dev` 的源码 | tag `4a0c4f0`、`pre-merge-2026-12-08` |
| 合并仓库（本项目） | `C:\Users\admin\Documents\默认项目\iori-merged` | 新建第三目录，两者合一 | 历史：`43f67ea`（公共祖先）→ `efc5456`（P2 树）→ 合并 `savepoint-2026-12-08` |

原项目 1、原项目 2 **在整个合并过程中未被修改**，可随时直接使用、无需任何还原操作。

## 2. 架构决策（决策日志）

1. **MCP 骨架 = 项目 1 模块化版**：
   `functions/mcp.js` 薄入口 → `functions/lib/mcp-server.js`（JSON-RPC 分发、鉴权、开关、请求日志）→ `functions/lib/mcp-tools.js`（工具实现）。项目 2 的 705 行单文件实现拆进 `functions/lib/mcp-tools-p2.js`。
2. **工具按名称并集**注册（同名工具以项目 2 实现为准），共 18 个。详见第 4 节。
3. **鉴权双键兼容**：同时接受 KV 的 `mcp_api_key`（项目 2 / 线上 Composio 连接器用）与 `mcp_auth_token`（项目 1 用），恒定时间比较，任一匹配即通过。`mcp_enabled` 开关保留（默认开启）。
4. **协议参数对齐验收测试**：服务名 `iori-nav-mcp`、默认协议版本 `2025-06-18`（supported 保留 `2024-11-05` / `2025-03-26` / `2025-06-18`）。
5. **合并目标 = 新目录** `iori-merged`，P1/P2 原目录不动（回滚保障）。
6. **数据库 Schema 统一版本 `v13`**（`PREVIOUS_SCHEMA_VERSION='v12'`）：并入项目 2 的书签同步 4 表 + 索引，与项目 1 的 `mcp_request_log` 表。所有 DDL 均幂等（`IF NOT EXISTS` / try-catch ALTER），任一线上部署（P1 的 `iori-nav-mcp-db`、P2 的 `book`）下次部署都会自动补齐缺表。
7. **后台设置页同时保留两个面板**：「同步」（项目 2）与「MCP」（项目 1），脚本加载顺序为 `admin-settings-sync.js` → `admin-settings-mcp.js` → `admin-settings.js`。
8. **测试适配原则**：只许改集合/计数类断言（工具数量、工具名列表），行为断言一律不动。

## 3. 冲突解决记录

git 三方合并（HEAD=P2 树，`savepoint-2026-12-08`=P1 树）共 6 处冲突：

| 文件 | 冲突类型 | 解决方式 |
| --- | --- | --- |
| `functions/constants.js`（L21-32） | `SCHEMA_VERSION` v12/v11 vs v7/v6 | 统一升为 `v13`/`v12`，注释注明合并两类表 |
| `functions/constants.js`（L91-131） | DB_SCHEMA 尾部：P2 同步 4 表 vs P1 `mcp_request_log` | **并集**：两侧表全部保留 |
| `schema.sql`（L57-102） | 同上 | **并集**（与 constants.js 保持一致） |
| `public/admin/index.html`（L630-634） | 设置页标签「同步」vs「MCP」 | 两个按钮都保留 |
| `public/admin/index.html`（L1907-1913） | 脚本引用 sync.js vs mcp.js | 三个脚本都引入，模块在前、`admin-settings.js` 在后 |
| `public/js/admin-settings.js`（L12-16） | 初始化 `sync?.init()` vs `mcp?.init()` | 两行都保留 |
| `functions/mcp.js`（add/add，L1-723） | P2 单文件 705 行 vs P1 模块化入口 23 行 | 采用 P1 薄入口 + 模块化融合（工具并集），见第 2、4 节 |

自动合并无冲突：`README.md`、`package.json`、`package-lock.json`、`scripts/update-versions.js`、`functions/admin/login.js`。

仅项目 1 有、直接并入：`functions/api/mcp/config.js`、`functions/lib/mcp-server.js`、`functions/lib/mcp-tools.js`、`public/js/admin-settings-mcp.js`。

## 4. MCP 工具并集（18 个）

同名工具（4 个）以项目 2 实现为准（`{code,data}` 包络，验收测试与线上 Composio 连接器均依赖此行为）；其余各自保留本项目实现。

**同名，取项目 2 实现（4）**：
`nav_list_categories`、`nav_delete_category`、`nav_get_settings`、`nav_update_settings`

**项目 2 独有名称（7）**：
`nav_add_site`、`nav_update_site`、`nav_delete_site`、`nav_list_sites`、`nav_add_category`、`nav_clear_cache`、`nav_export_sites`

**项目 1 独有名称（7，保留 `{ok,...}` 包络与父子分类/环检测/URL 查重/favicon/隐私继承等逻辑）**：
`nav_create_bookmark`、`nav_update_bookmark`、`nav_delete_bookmark`、`nav_list_bookmarks`、`nav_create_category`、`nav_update_category`、`nav_refresh_cache`

完整排序列表：
`nav_add_category, nav_add_site, nav_clear_cache, nav_create_bookmark, nav_create_category, nav_delete_bookmark, nav_delete_category, nav_delete_site, nav_export_sites, nav_get_settings, nav_list_bookmarks, nav_list_categories, nav_list_sites, nav_refresh_cache, nav_update_bookmark, nav_update_category, nav_update_settings, nav_update_site`

项目 1 独有的 `nav_update_category`（改分类：改名/换父级/排序/隐私，含环检测）是项目 2 没有的能力，并集后首次两边可用。

## 5. 数据库 Schema 变更（v13）

新增（全部 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`，幂等）：

- 书签同步（项目 2）：`bookmark_sync_clients`、`bookmark_sync_folders`（+`idx_sync_folders_category`）、`bookmark_sync_sites`（+`idx_sync_sites_site`）、`bookmark_sync_delete_guards`，以及 `category.sync_key` / `category.sync_data`、`sites.sync_key` / `sites.sync_data` 增量列与索引。
- MCP 日志（项目 1）：`mcp_request_log`（后台「设置 → MCP」实时展示，仅保留最近若干条）。

迁移机制：`functions/lib/schema-migration.js` 的 `ensureSchemaReady(env)`，KV 门闩 `schema_migrated_v13`；迁移成功后 best-effort 清理 `schema_migrated_v12` 旧标记。任一旧部署（P1 的 v7 或 P2 的 v12）升级后都会只跑一次幂等补齐。

## 6. 测试与验收（2026-12-08 实测结果）

- **全套测试：`npm test` 535 个 / 523 通过 / 12 失败**。12 个失败全部位于 `test/update-staged-versions.test.mjs`（git hook 相关：沙箱内 `error: cannot spawn .husky/pre-commit`）——**在项目 2 原版运行同一文件同样失败，属运行环境固有问题，与合并改动无关**。
- **MCP 验收测试 `test/mcp.test.mjs`：18/18 全部通过**（鉴权、GET 形状、initialize、-32601、未知工具 isError、18 工具名单、全部行为契约）。适配点仅 3 处集合/计数断言（11→18），行为断言一字未动。
- 语法检查：184 个 JS 文件 `node --check` 全过。
- 扩展构建：`npm run build:extension` 成功（`iori-nav-chrome.zip` 已打包）。
- **冒烟（:8790 实测通过）**：
  - 首页 GET / → 200；
  - 后台登录 → 设置页同时出现「同步」「MCP」两个面板（`data-tab="sync-settings"` + `data-tab="mcp-settings"` 与两个脚本均在）；
  - `POST /mcp` initialize → `serverInfo.name='iori-nav-mcp'`、`protocolVersion='2025-06-18'`、`listChanged:false`；
  - `tools/list` → **18 个工具全部就位**；
  - 实调 5 个工具全部成功：`nav_add_category`（建分类）、`nav_add_site`（加书签）、`nav_list_sites`（查回数据落库）、`nav_update_category`（P1 独有，不存在 id 正确报「分类不存在」）、`nav_export_sites`（P2 独有，categories/sites/exported_at 齐全）；
  - `/api/mcp/config`（P1 的 MCP 面板数据源）→ 200，返回服务信息、令牌、工具清单。
  - 鉴权：无令牌 `POST /mcp` → 401（JSON-RPC `-32001`）。

## 7. 回滚手册

**原则：原项目从未被改动，回滚 = 直接用回原目录，零操作。**

| 需求 | 操作 |
| --- | --- |
| 放弃合并、继续用项目 1 | 直接使用 `C:\Users\admin\Documents\默认项目\iori-nav`（tag `savepoint-2026-12-08` 即合并前状态） |
| 放弃合并、继续用项目 2 | 直接使用 `C:\Users\admin\WorkBuddy\2026-12-07-20-38-58\iori-new\src`（tag `4a0c4f0` 即合并前状态） |
| 合并仓库整体不要了 | 删除 `C:\Users\admin\Documents\默认项目\iori-merged` 即可，不影响任何原项目 |
| 想从合并仓库回退某次提交 | `git -C iori-merged log` 查提交；`git revert <commit>` 或 `git reset --hard <commit>`（合并仓库可整体丢弃，此操作无外部影响） |
| 极端情况：原目录也损坏 | 解压备份 zip：`C:\Users\admin\Documents\默认项目\_pre-merge-backup\iori-nav-pre-merge.zip` 与 `iori-new-src-pre-merge.zip`（合并前整包备份，约 23.4 MB each） |

**合并仓库自身的可回滚锚点**：提交 `efc5456`（= 项目 2 完整树）+ tag `merged-v1`（合并完成态）。任何时候 `git -C iori-merged reset --hard efc5456` 即回到「仅项目 2」状态。

## 8. 后续注意事项

1. **`wrangler.toml` 被 gitignore，不随仓库走**。合并版部署前要自己准备绑定，**不要**把任一原项目的绑定照抄过来：

   | | P1 部署 | P2 部署 | 合并版（待建） |
   | --- | --- | --- | --- |
   | D1 | `iori-nav-mcp-db` | `book` | 自定（建议新库，或指定沿用其一） |
   | KV（NAV_AUTH） | `cfca9d6542474792bca5f8d294c84600` | `61bba8b96c154b13860df74f676648d8` | 自定 |

2. 部署合并版后，KV 里两个鉴权键（`mcp_api_key` / `mcp_auth_token`）只需设置一个即可工作；建议按实际客户端迁移进度决定保留哪个。
3. 扩展（Chrome 插件）与书签同步功能来自项目 2；后台 MCP 面板与请求日志来自项目 1。两套后台面板已同页共存。
4. P2 线上（`iori-nav-b57.pages.dev`）与 P1 部署均保持原样独立运行；合并版是第三个独立部署，验证无误后再考虑切换流量。
