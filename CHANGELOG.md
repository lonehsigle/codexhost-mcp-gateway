# 更新日志

## 0.10.0 - 2026-12-31

- **全面适配 CodexHost v0.49 – v0.70.0 跨端主题、面板快捷键与桌面背景继承**：
  - 修复 `web/index.mjs` 主题嗅探漏检 CodexHost `v0.49+` 显式属性 `data-cx-color-scheme` 与 `data-color-scheme` 的问题，新增对宿主原生 `api.colorScheme` / `api.onColorSchemeChange` / `api.locale` / `api.onLocaleChange` 的优先订阅，彻底解决系统暗色 + 宿主显式亮色（反色主题）误判问题。
  - `page/index.mjs` 全局快捷键监听升级为捕获阶段并拦截 `Escape` 冒泡（`stopPropagation` / `stopImmediatePropagation`），确保关闭网关右侧抽屉或弹窗时不再误关闭 CodexHost 独立插件面板。
  - `page/style.css` 与 `web/style.css` 背景色回退链新增 CodexHost `v0.70.0` Desktop 自定义表面背景变量 `--codexhost-resolved-surface-bg`。
- **智能导入会话桥接与本机 Skills 扫描对齐 CodexHost v0.70.0**：
  - `backend/codexhost-session.mjs` 补齐 CodexHost `v0.70.0` 全部 27 款内置 Harness 展示名称（新增 `command-code`、`grok-bot`、`muse`、`muse-app`、`codex-usage`），解析会话在等待人工回答 `pendingQuestions` 时透出问题摘要并自动顺延活跃超时（总硬上限 60 分钟），同时为后端 `dispose()` 会话取消设置 `<1s` 快速退场护栏。
  - 新增 `host/open-session` 后端能力（基于 `ctx.windows.showHost`），在 Codex Desktop 独立插件页与 CH Web 侧边栏均可一键直达智能解析会话。
  - `backend/skills-hub.mjs` 本机 Skills 扫描同步 CodexHost `v0.70.0` `skill-library` 目录规范，新增 `OMP_AGENT_DIR`（`~/.omp/agent/skills`、`~/.omp/skills`）及 `CLAUDE_CONFIG_DIR`、`CURSOR_CONFIG_DIR`、`KIRO_HOME`、`QWEN_HOME` 环境变量支持。
- **扩展摘要与打包门禁加固**：
  - 精炼 `manifest.json` 摘要文案（前 160 字高密度概括核心能力），完美适配 CodexHost `v0.70.0` 自动生成的 Agent 扩展摘要 `extensions-summary.md`。
  - `scripts/pack.mjs` 新增禁止声明 `permissions` 校验、PNG 文件魔数校验与 ZIP `SHA-256` 校验和输出。

## 0.9.0 - 2026-12-17

- **MCP 2025-03-26 工具注解（Tool Annotations）全链路透传与只读安全模式**（借鉴 `metatool-ai/metamcp` / `samanhappy/mcphub` 安全治理理念）：
  - 探测上游 MCP、保存/导入快照、构建聚合目录以及通过 `tools/list`、`hub_search_tools`、`hub_describe_tool` 返回时，全链路保留并清洗标准 `annotations`（`title`、`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`）；并为自定义 HTTP API（`GET/HEAD` 自动标记只读、`DELETE` 标记高危、`PUT` 标记幂等）、本地 CLI、RSS 聚合工具与 Skills 聚合工具自动推导语义注解。
  - 网关新增**全局只读安全模式**（`gateway.readOnlyMode`）与**单请求动态只读请求头**（`X-MCP-Read-Only: 1`）：开启后严格拦截所有未声明 `readOnlyHint: true` 或声明了 `destructiveHint: true` 的工具及本地 CLI 调用，并在审计日志记录拦截详情；顶栏同步显示醒目的「只读模式」安全徽章，工具卡片与工具详情抽屉展示「只读 / 高危」徽章。
- **工具返回结果智能压缩省流引擎**（借鉴 `headroomlabs-ai/headroom` 上下文压缩思路，零依赖纯 JS 实现）：
  - 新增 `gateway.maxToolOutputChars`（支持在设置页一键切换 `关闭 / 16K / 32K / 64K` 或自定义上限）。当工具返回超限时，自动对 JSON 文本执行保结构智能裁剪（截断超长数组并附省略提示对象、缩短超长字符串字段，保证结果仍为合法可解析 JSON），对普通文本执行头尾保留+中间省略裁剪，并在审计日志与调试台实时展示节省字符数（`savedChars`）与估算节省 Token。
- **上游 `stdio` 子进程空闲自动休眠回收 + 单上游直连路由 `/mcp/u/<id-or-slug>`**：
  - 新增 `gateway.stdioIdleTimeoutSec`（默认 `600` 秒，可设为 `0` 关闭），后台轻量定时回收无在途请求的空闲 `stdio` 子进程以释放本机内存，下次调用时毫秒级按需重新拉起。
  - 网关新增单上游直连端点 `/mcp/u/<id-or-slug>`，严格隔离并直出该上游 MCP 下的启用工具（拒绝越权调用其他上游/API/CLI 工具）；「一键复制配置」与「一键分发」作用域下拉同步支持选择任意单上游直连端点。
- **内置 AI 客户端扩至 25 款 + 项目级 MCP 配置一键写入**：
  - 新增 **DeepSeek Desktop**（`~/.dsh/profiles/desktop/cordis.patch.yml`，支持 `DSH_HOME`）与 **DeepSeek Web**（`~/.dsh/profiles/web/cordis.patch.yml`）两款内置客户端，泛化注释保留型 YAML 局部补丁引擎以原生支持 `dsh-cordis-yaml`（`mcp-manager:` 节点）配置读写。
  - 「一键分发与同步」新增**「项目级 MCP 配置一键写入」**工作台：指定任意代码仓库目录即可多选一键写入或移除 `.mcp.json`（Claude Code）、`.cursor/mcp.json`（Cursor）、`.vscode/mcp.json`（VS Code）、`.codex/config.toml`（Codex）与 `opencode.json`（OpenCode），支持总入口、分类直连或单上游直连作用域并自动备份原文件。
- **可观测性指标与日志筛选升级**：
  - 「调试与日志」顶部新增 4 项实时可观测性卡片（近期调用总数、调用成功率、平均耗时、输出压缩省流字符/估算 Token 与活跃 `stdio` 连接数），日志列表支持按状态（全部/成功/失败）与关键词实时筛选，触发压缩的调用展示绿色省流徽章。
  - `GET /health` 响应同步增强，输出 `readOnlyMode`、`maxToolOutputChars`、`stdioIdleTimeoutSec`、`activeStdioConnections`、`totalCalls`、`errorCalls` 与 `savedChars`。

## 0.8.2 - 2026-12-16

- **全面适配最新版 CodexHost 0.48.0（向下兼容 0.45+）后端 IPC 严格契约与并发限流**：
  - 修复 CodexHost 0.45+ / 0.48.0 后端 `op: "harness"` 并发上限（16）在全部 23 款内置 Harness 下被触发的问题：`SmartImportSessionManager.#decorateHarnesses` 升级为有界并发池（并发上限 6），并补齐全部 23 款内置 Harness 展示名称（含 `minimax-code`、`doubao`、`dsh`、`workbuddy-cn`、`antigravity`、`cursor-cli`、`kimi-code`、`kiro-cli` 等）。
  - 后端 `activate(ctx)` 所有 RPC 出口统一接入严格 JSON 清洗器（`sanitizeIpcPayload`，递归剔除 `undefined` 与非有限数字，100% 满足严格 JSON IPC 序列化校验）与 `2 MiB` 响应体积 4 级渐进瘦身保护（`fitIpcResponsePayload`，极端大目录场景下避免触碰宿主 IPC 帧上限）。
- **对齐 CodexHost 0.48.0 内置客户端配置路径与本机 Skills 扫描目录（内置目标扩至 23 款）**：
  - 按 CodexHost 官方内置插件约定拆分并对齐国际版 **WorkBuddy**（`~/.workbuddy-ai/mcp.json`，支持 `WORKBUDDY_CONFIG_DIR`）与中国版 **WorkBuddy CN**（`~/.workbuddy/mcp.json`，支持 `WORKBUDDYCN_CONFIG_DIR`）。
  - 增强 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、Kimi Code（`~/.kimi-code` / `KIMI_CODE_HOME`）、Cursor（`cli-config.json` / `CURSOR_CONFIG_DIR`）、Hermes（`HERMES_HOME`）、Grok CLI（`GROK_HOME`）、Kiro（`KIRO_HOME`）与 Qwen Code（`QWEN_HOME`）的探测与环境变量支持。
  - 同步 CodexHost 0.48.0 `skill-library` 目录规范，本机 Skills 扫描新增 `$CODEX_HOME/skills`、`~/.pi/agent/skills`、`~/.pi/skills`、`~/.config/opencode/skill`、`~/.dsh/skills`（`DSH_HOME`）、`~/.agent/skills`、`~/.gemini/antigravity-cli/skills`、`~/.copilot/skills`、`~/.hermes/skills`、`~/.minimax/skills`、`~/.workbuddy-ai/skills`、`~/.workbuddy/skills` 与 `~/.kimi-code/skills`，并增强单个畸形 `SKILL.md` 容错跳过保护。
- **升级 CodexHost 0.48.0 Web 一级侧边栏原生主题、安全区与会话直达**：
  - `page/style.css` 与 `web/style.css` 升级为三层语义变量回退（`--cx-page-*` → `--dsw-alias-*` → 兜底色值）并接入 `var(--dsh-frame-top-clearance, 0px)` 窗口顶部安全区避让，Web 侧边栏与 Desktop 亮暗主题更贴合原生宿主。
  - `web/index.mjs` 完整透传 CodexHost Web `api.navigate.openThread`、`assets`、`storage`、`harnesses` 能力并实时同步容器 `lang`/`colorScheme`；「智能导入」会话解析中与完成后在 Web 端新增**「打开会话」**按钮一键直达对应 Thread。
- **打包校验对齐 CodexHost 0.48.0 `hostExtensionManifestV2Schema` 规范**：
  - `scripts/pack.mjs` 新增扩展名白名单、可移植路径与保留名检查、大小写与 NFC 路径去重、前后端入口互斥、Manifest 字段长度上限及静态安全预检。

## 0.8.1 - 2026-12-15

- 修复上游 `tools/list` 只读第一页的问题。单次和批量探测自动翻页，合并同一连接上的并发请求。重复游标、格式错误或超出限制时保留上次完整清单。
- 更换连接配置会清空旧工具并提示重新探测，忽略已过期的返回结果。仅修改名称、描述或分类会保留工具。
- 渐进式 `hub_search_tools` 支持 `offset`，返回匹配总数与下一页位置。分类直连和 `hub_describe_tool` 保留 MCP 参数中的 `$defs`、`oneOf` 等约束。修复大量同前缀工具的暴露名称重复问题。
- 工具详情增加搜索和分页。展开卡片时最多渲染 25 个工具，支持按原始名称、别名或描述检索。渐进模式列出 4 个固定工具时跳过全量目录构建。

## 0.8.0 - 2026-12-12

- 新增「添加 CLI」，将非交互式命令接入渐进式发现、全量直出、分类直连和调试台。参数模板自动生成 MCP 输入声明。
- 新建和导入的 CLI 默认停用。执行器限制并发、运行时间和输出大小，审计日志省略参数值与命令输出。

## 0.7.2 - 2026-12-10

- **网关启动异常全局诊断横幅与端口冲突一键恢复**：
  - 后端监听失败时新增结构化错误码 `errorCode`（如 `EADDRINUSE` / `EACCES`）并在发生端口冲突时自动探测本机下一个可用空闲端口 `suggestedPort`。
  - 前端在所有标签页顶部新增全局「网关启动异常」诊断横幅：端口被占用时明确提示冲突端口号与常见原因（如旧版或预览实例未退出）、展示原始错误信息，并提供**「一键改用空闲端口」**、**「重试启动」**与**「前往网关设置」**快捷操作；顶栏状态徽章同步升级为醒目的「端口 {port} 冲突」并支持悬浮查看报错与点击直达设置页。

## 0.7.1 - 2026-12-10

- **插件市场静态安全扫描兼容修复**：调整 `backend/skills-hub.mjs` 内置「Security Audit Checklist」模板说明措辞，避免文档示例触发 CodexHost 扩展市场 `Function constructor` 静态正则误报，保障官方插件市场自动校验与上架同步。

## 0.7.0 - 2026-12-10

- **Skills 多源聚合市场与统一托管引擎（零外部依赖）**：
  - 新增纯 Node 22 ESM Skills 聚合与托管引擎（`backend/skills-hub.mjs`），整合**内置精选离线市场**（涵盖代码审查、系统调试、架构设计、安全审计、文档与接口规范等高频模板及附属检查清单）、**`skills.sh` 开放目录**、**GitHub 官方仓库**（`anthropics/skills`、`openai/skills`、`vercel-labs/agent-skills`）以及用户自定义的 **GitHub 仓库 / JSON 索引源**，内置 10 分钟 TTL 缓存、有界字节读取、SSRF 防护与部分源离线优雅降级。
  - 搜索框支持智能识别粘贴的 `skills.sh` 链接、GitHub 仓库/目录 URL、`owner/repo` 简写或直连 `SKILL.md` 链接，提供安装前只读源码预览与一键安装到指定分类；托管包落地至 `<activeDataDir>/skills/<skillId>/` 保持 `gateway-state.json` 轻量可迁移。
  - 支持一键扫描并收拢本机各 AI 客户端目录（`~/.claude/skills`、`~/.codex/skills`、`~/.cursor/skills`、`~/.agents/skills`、`~/.gemini/config/skills` 等）中已有的 Skills 及配套参考文件，自动按 Slug / 路径去重。
- **固定 3 工具 + 原生 MCP Prompts 统一输出与分类硬隔离**：
  - 无论在网关内安装多少个 Agent Skills，对外恒定仅暴露 3 个精炼只读聚合工具（`skills_list`、`skills_get`、`skills_read_file`），不膨胀工具列表与上下文；同时自动通过原生 MCP `prompts/list` 与 `prompts/get` 暴露 `skill_<slug>`（支持传入 `task` 上下文一键调用）。
  - `skills_read_file` 与附属文件读写严格限定在对应 Skill 托管目录沙箱内，阻断 `../` 路径穿越、绝对路径与符号链接逃逸，拒绝读取二进制文件；所有聚合工具完整接入单工具即时开关、别名/描述覆写、Token 估算、调试台试跑与审计日志。
  - 分类直连端点 `/mcp/c/<slug>` 严格执行分类作用域硬隔离：无启用 Skill 的分类零工具与零 Prompt 污染；有 Skill 的分类仅暴露该分类下的 Skills 与 Prompts，拒绝跨分类检索、读取与 Prompt 越权调用。
- **全新「Skills 聚合市场」导航工作台与全量配置迁移**：
  - 新增一级导航 Tab **Skills 聚合市场** 与 5 个右侧滑出抽屉（安装前预览、新建/编辑 Skill、正文 `SKILL.md` 与附属文件可视化编辑器、本机 Skills 扫描收拢、市场源管理）；「分类与工具」工作台无缝整合 `Agent Skills` 类型筛选、受管 Skill 卡片与可折叠「Skills 聚合工具与 Prompts（对外固定暴露）」治理卡片。
  - 全量配置导出/导入（`bundle/export` & `bundle/import`）完整纳入托管 `skills`（含 `SKILL.md` 与全部附属文件）、`skillSources`（含请求头 `<REDACTED>` 脱敏）与 `skills:builtin:*` 工具覆写规则。

## 0.6.1 - 2026-12-07

- **RSS 引擎 SSRF 防护、私有认证头隔离与分类作用域深度加固**：
  - 将 `isPrivateOrLocalIp` 升级为完整 128 位 IPv6 展开校验，拦截 WHATWG URL 自动十六进制规范化后的 IPv4-mapped IPv6（如 `[::ffff:7f00:1]`、`[::ffff:a9fe:a9fe]`）、IPv4-translated、NAT64（`64:ff9b::/96`）、6to4、Teredo、ULA 与链路本地地址；新增 DNS 校验结果固定连接（`performPinnedRequest`）阻断 DNS rebinding TOCTOU 窗口，并原生支持 `gzip`/`deflate`/`br` 有界解压。
  - 为 `fetchSingleFeed` 补全安全重定向校验（`fetchWithSafeRedirects`），阻断公网 RSS 源 30x 跳转至内网/本机服务，且发生跨源重定向时自动剥离 `Authorization`、`Cookie`、`Proxy-Authorization` 及订阅源自定义请求头。
  - 严格按完整 `origin`（含协议与端口）管理本地源白名单与私有 `feed.headers` 附带条件：调用 `rss_fetch_item` 访问第三方外链时不再泄露私有订阅源认证头，亦不可借本地 RSSHub 主机扫描本机其他端口；`knownItems` 升级为 `Set<feedId>` 多归属索引并移除反向父域匹配，彻底封堵同主机跨分类绕过 `/mcp/c/<slug>` 隔离的风险，同时为内存缓存增加容量与过期驱逐、修正非数字 `cacheTtlSec` 的 `NaN` 边界。
- **OAuth 2.1 协议安全与回调状态机加固**：
  - 在 `discoverOAuthMetadata`、刷新路径与前端打开浏览器前严格校验 OAuth 端点协议（仅放行 `https:` 或回环 `http://127.0.0.1` / `localhost` / `[::1]`），拦截恶意上游注入 `javascript:` 或本地 URI Scheme。
  - OAuth 本地回调处理器增加 `exchanging` 原子状态锁防并发重入，收到错误 `state` 或缺少 `code` 的探测/预取请求时仅返回 400 而不再摧毁等待中的合法登录会话；修复 `getValidAccessToken` 在 `forceRefresh: true` 或令牌已过期且刷新失败时仍返回旧失效令牌的问题。
- **上游 MCP 并发稳定、Legacy SSE 完整实现与协议合规**：
  - 区分 JSON-RPC 业务错误（`UpstreamRpcError`）与传输故障，单个并发工具调用返回参数/业务错误不再误杀同连接 `stdio` 子进程与并发请求；为 `HttpMcpConnection.ensureReady` 补充 `initPromise` 初始化并发合并锁。
  - 完整实现 Legacy MCP `sse` 传输客户端（`GET /sse` 发现 `event: endpoint` + 持续事件流收包 + 405 自动回退 + 混合同步响应兼容），并为 Streamable HTTP 的 `text/event-stream` 响应改为流式逐块解析，收到匹配 `id` 的 JSON-RPC 响应即取消流提前返回。
  - 按 JSON-RPC 2.0 规范区分无 `id` 通知（所有方法统一返回 HTTP 202 空体）与显式 `id: null` 请求；修复 `/mcp/c/uncategorized` 在 `initialize` 时返回误导性未知分类提示的问题。
- **数据安全、配置脱敏与前端交互修复**：
  - 修复 `patchCodexToml` 漏匹配 TOML 数组表头（`[[projects]]` 等）导致误删后续配置的问题；AI 客户端配置同步（含 Bearer Token）与备份恢复统一保留/收紧为 `0o600` 文件权限。
  - 补全 `redactExportBundle` 对 `upstreams[].args`（CLI 凭据参数、Header 参数、数据库连接串）与各资源 URL 内联密码/敏感查询参数的 `<REDACTED>` 脱敏；在 `saveToolOverride` 入口拦截原型污染键与非法前缀；`importBundle({ replace: true })` 同步清理被替换上游残留的孤儿 OAuth 令牌。
  - 修复 AI 客户端同步页修改「写入后的 MCP 名称」后点击「一键写入」被陈旧闭包忽略的问题；修复工具配置弹窗误将 RSS 动态默认描述固化为永久 override 的问题；串行化 `GatewayStore.appendLog` 落盘写入，在会话解析 Prompt 中补齐 `feeds` Schema，并统一复用 `http-utils.mjs` 有界流读取器。

## 0.6.0 - 2026-12-07

- **模式 A 零依赖 RSS / Atom / JSON Feed / Reddit 聚合能力**：
  - 新增纯 Node 22 ESM 零外部依赖 RSS 聚合引擎（`backend/upstream-rss.mjs`），原生解析 **RSS 2.0**、**Atom 1.0**、**JSON Feed 1.1** 及 **Reddit 公开 `.json`**（优先拉取点赞数 `score`、评论数 `numComments` 与 Flair，失败自动无缝回退 `.rss`），支持自定义 `User-Agent`、`${ENV_VAR}` 请求头展开、有界字节读取（2 MiB）与短期内存 TTL 缓存（零本地文章数据库）。
  - **恒定 3 工具暴露，不撑爆上下文**：无论网关内管理多少条 RSS 源，对外仅固定暴露 `rss_list_feeds`、`rss_fetch_feeds` 与 `rss_fetch_item` 三个聚合工具，完整接入单工具即时开关、对外别名/描述覆写、Token 估算、在线试跑调试台与网关审计日志。
  - **严格分类作用域硬隔离**：通过分类直连端点 `/mcp/c/<slug>` 访问时，仅对存在启用 RSS 源的分类暴露聚合工具（无 RSS 源的分类零污染），且后端强制将拉取与条目查询作用域锁死在该分类内，拒绝跨分类参数与跨分类 `feedIds` 越权访问；`rss_fetch_item` 内置 SSRF 防护与重定向校验（阻断私网、回环及云元数据地址）。
- **RSS 纯治理工作台、精选预设、OPML 批量导入导出与智能导入识别**：
  - 坚持网关克制边界（不做信息流阅读器 UI）：工作台新增「添加 RSS 源」右侧抽屉（内置 12 款涵盖 Reddit / Hacker News / GitHub / AI 博客的高频预设 + 手动表单 + OPML 批量导入/导出与实时预览）、RSS 源卡片、右侧「连通性诊断」抽屉（展示格式/状态与最多 5 条验活标题样本）以及可折叠的「RSS 聚合工具（对外固定暴露）」治理卡片。
  - 「智能导入」新增 OPML XML、RSS/Atom/JSON Feed URL 与 Reddit 板块链接（自动补全 `.rss`）的本地极速识别与占位符检测；全量导出/导入配置（`bundle/export` & `bundle/import`）完整纳入 `feeds`、请求头 `<REDACTED>` 脱敏与 `rss:builtin:*` 工具覆写规则。

## 0.5.1 - 2026-12-06

- **运行期 `${ENV_VAR}` 真实展开与 OAuth 占位符兼容**：
  - 上游 `stdio` MCP（`command`、`args`、`cwd`、`env`）、远程 `HTTP/SSE` MCP（`url`、`headers`）以及自定义 HTTP API（`url`、`headers`、`auth`）在运行期真正展开系统环境变量中的 `${ENV_VAR}`（不干扰 `${userHome}` 与 REST 路径模板 `{param}`），避免内置预设中的 `TAVILY_API_KEY: "${TAVILY_API_KEY}"` 或 `Bearer ${GITHUB_TOKEN}` 将真实环境变量覆盖为字面量。
  - 远程 MCP 鉴权识别（`hasExplicitAuthHeader`）自动忽略未展开的 `${VAR}` / `<REDACTED>` 占位符，未配置环境变量时可顺畅交由 OAuth 2.1 浏览器授权接管。
- **全链路安全加固与协议边界修复**：
  - 新增纯 Node 有界 HTTP 响应流读取（`backend/http-utils.mjs`），为上游 HTTP MCP（4 MiB）、官方 MCP Registry（2 MiB）、OAuth 2.1 元数据/令牌接口（512 KiB）与 CodexHost 本地会话接口（4 MiB）统一加上响应体体积上限并及时释放未消费响应流；为 `stdio` 子进程标准输出缓冲增加 16 MiB 防护上限与 `stdin.write` 断管保护。
  - 修复 IPv6 监听地址（如 `::1`）在本地网关与前端拼接 URL 时缺少方括号导致的请求解析失败；按 JSON-RPC 2.0 规范对空批量请求 `[]` 返回 `-32600 Invalid Request`，并对非对象数组 `arguments` 增加类型校验。
  - 加固原子文件写入（`atomicWriteJson` / `atomicWriteText`）失败时自动清理 `.tmp` 临时文件；全面清洗 `bundle/import` 外部配置导入并过滤 `__proto__` / `constructor` / `prototype` 原型污染键，支持合并重映射 `toolOverrides` 与 `customTargets`，并统计提示含 `<REDACTED>` 的脱敏字段数量。
  - 修复 Codex TOML 单引号表头 `[mcp_servers.'name']` 局部更新、Hermes YAML 同级注释保留与单行 `{ k: v }` 请求头解析，并移除 `backend/index.mjs` 内的重复函数声明。
- **前端交互、CodexHost Web 侧边栏与移动端窄屏优化**：
  - 修复「网关与存储」手动粘贴 JSON 到导入框后「导入配置」按钮未即时解锁的问题；修复「调试与日志」在选中工具被删除后未自动回退到可用首项的问题。
  - 修复 CodexHost Web 左侧一级侧边栏深色模式在缺少 `--cx-page-*` 宿主变量时未回退深色底的问题，补全 `html[data-ds-dark-theme]` 监听与信号中止自动清理；加固全局快捷键（`/`、`N`、`R`、`Esc`）可见性与宿主焦点隔离，防止面板隐藏或焦点在宿主控件时误触发。
  - 为备份快照恢复补充二次确认弹窗，修复 OAuth 回调端口输入框敲键失焦与内置目标格式下拉框状态，消除右侧抽屉滑入半透明透影，补齐剩余双语词条并加固 390px 移动窄屏防横向溢出。

## 0.5.0 - 2026-12-06

- **「添加 MCP」内置搜索、22 款精选预设与官方 MCP Registry 在线检索**：
  - 在「添加上游 MCP」右侧抽屉新增默认首推标签页「搜索与预设」（4 标签：`搜索与预设 | 手动表单 | 粘贴 JSON 批量导入 | 本机扫描导入`），内置 **22 款高频精选 MCP 预设**（Context7、DeepWiki、Playwright、GitHub、Notion、Filesystem、Sequential Thinking、Memory、Chrome DevTools、Exa、Tavily、Fetch、Linear、Figma、Supabase、Sentry、Stripe、Vercel、Cloudflare、PostgreSQL、Git、Time）支持 0ms 本地即时筛选，并提供热门快捷搜索胶囊与免密钥一键添加。
  - 新增纯 Node 零依赖官方 MCP Registry 检索客户端（`registry.modelcontextprotocol.io/v0/servers`，自动附加 `version=latest`、过滤非 `active` 版本、官方命名空间加权与第三方封装降权、按端点去重、10 分钟 TTL 缓存与超时离线优雅降级）。
  - 支持智能地址解析：在搜索框直接粘贴远程 MCP URL、`@scope/pkg`、npmjs / PyPI 链接或 GitHub `owner/repo` 即可实时识别并一键预填或添加；搜索框采用常驻节点与局部 DOM 刷新，打字与中文输入法全程零失焦。
  - 手动表单的 `stdio` 启动命令输入框支持粘贴单行完整命令（如 `API_KEY=xxx npx -y @playwright/mcp@latest --headless`）自动拆解为启动命令、多行参数与环境变量。
- **单工具即时开关 & 上下文 Token 省流估算**：
  - 基于工具名、描述与 `inputSchema` 实时估算每个工具的上下文 Token 消耗；在卡片展开工具行与右侧「探测结果与工具清单」抽屉内均新增单工具即时切换开关（Switch）与 `~N tok` 徽标，抽屉顶部展示启用/禁用 Token 预算汇总并支持「全部启用」，顶栏实时显示渐进式发现模式每轮节省的上下文 Token。
- **安全诊断、默认脱敏导出与备份快照在线预览**：
  - 自动扫描上游 MCP 与 HTTP API 中引用的 `${ENV_VAR}` 环境变量（排除 `${userHome}` 等编辑器变量），在卡片上即时展示「缺 N 环境变量」告警徽章并纳入「需要处理」筛选。
  - 「网关与存储」全量导出配置默认勾选**脱敏导出**，自动将明文 Token / API Key / 密码替换为 `<REDACTED>` 或 `Bearer <REDACTED>`（同时保留 `${ENV_VAR}` 占位符），需要无损迁移时可手动取消勾选。
  - 「一键分发与同步」底部备份列表新增**预览快照**按钮，恢复前可通过右侧带行号只读抽屉查看完整 JSON / TOML / YAML 备份源码并一键恢复。
- **CodexHost Web 一级侧边栏直达 + 全局键盘快捷键**：
  - 新增 `web/index.mjs` 与 `web/style.css` 入口，在 CodexHost Web 通过 `api.panels.register({ placement: "main" })` 直接挂载至左侧一级侧边栏「MCP 聚合网关」，同时保留 Codex Desktop 插件页入口，打包脚本自动同步双端样式。
  - 新增输入焦点安全的键盘快捷键：`/` 聚焦搜索、`N` 快速打开「搜索与预设」添加 MCP、`R` 刷新概览、`Esc` 关闭抽屉/弹窗。

## 0.4.0 - 2026-12-06

- **本机已有 MCP 一键扫描收拢**：
  - 自动扫描本机已安装的 AI 客户端配置文件（JSON / JSONC / Codex TOML / OpenCode / Antigravity / Copilot / ZCode / Hermes YAML），按签名合并跨客户端重复项并标注发现来源，一键收拢进聚合网关统一归类管理。
  - 自动展开 VS Code `${userHome}` 路径变量，自动保护并跳过厂商内置 MCP（如 Codex `node_repl`、Claude plugin cache、Antigravity builtin）及指向本聚合网关与 CodexHost `:4398/mcp` 的本地回环条目（防套娃）。
  - 在「分类与工具」工具栏新增柔和发现胶囊「发现 N 个本机 MCP · 一键收拢」，并在「添加上游 MCP」抽屉新增「本机扫描导入」标签页。
- **22 个内置 AI 同步目标 + 主从分栏工作台**：
  - 内置同步目标从 8 个扩充至 **22 个**（新增 GitHub Copilot CLI、Grok、Pi、Oh My Pi `omp`、CodeBuddy、Qwen Code、Kiro CLI、Kimi Code、WorkBuddy、Qoder、Qoder CN、ZCode、Devin CLI、Hermes 等），并支持更精准的安装文件探测与多格式原生写入（Antigravity `serverUrl`、Copilot 保留 `tools` 白名单、VS Code JSONC 保留 `inputs`/`gallery`/`version` 元数据、ZCode `mcp.servers`、Hermes YAML 注释保留型局部更新）。
  - 「一键分发与同步」重构为**左侧客户端列表 + 右侧详情主从分栏视图**，默认聚焦已检测/已接入/自定义客户端并可按需展开未检测客户端；右侧支持行内修改路径与一键恢复默认路径、展示该客户端原生已配置 MCP 芯片，以及通过带行号只读抽屉查看原生配置文件原文。
- **右侧滑出抽屉、带行号代码编辑器与工作台效率升级**：
  - 编辑/添加 MCP 与 HTTP API、工具级覆写、探测结果与工具清单查看、原生配置查看全部升级为**右侧滑出抽屉**，保留左侧主工作台上下文。
  - 粘贴 JSON 与 OpenAPI 导入区引入**带行号同步滚动代码编辑器**，粘贴 JSON 支持边输入边实时识别 MCP 名称/数量或提示语法错误，并内置官方 MCP Registry 与 MCP.so 社区目录快捷入口（按语言自动切换中英文站）。
  - 工具栏新增「全部 / 需要处理」分段计数筛选与「批量探测」并发探测按钮；`stdio` 上游启动前增加 `${userHome}` 自动展开及可执行文件/脚本/工作目录预检诊断，HTTP 探测遇到 404/405 自动补充 SSE 鉴权探针。

## 0.3.3 - 2026-12-06

- **全栈安全、协议与 Shadow DOM 深度质检加固**：
  - 本地 MCP 网关 CORS 收敛为仅允许回环地址（`127.0.0.1` / `localhost` / `[::1]`）与 `app://-`，补充顶层 HTTP 异常兜底与 `/mcp/c/<slug>` 畸形百分号编码校验，并对调用审计日志中的敏感参数字段（`password`、`token`、`apiKey`、`secret`、`authorization`、`cookie` 等）自动脱敏。
  - 强化自定义 HTTP API 的 JSON 请求体模板插值，字符串内占位符自动做 JSON 转义（含引号、换行不再破坏 JSON 语法），并将响应体流式读取上限收敛至 512 KiB。
  - 修复 OAuth 2.1 动态客户端注册（DCR）网络异常时的回环端口泄漏，回调完成后主动释放 keep-alive 连接（`closeAllConnections()`）并定期清理过期会话；前端 OAuth 轮询升级为非重入链式 `setTimeout` 与连续失败 3 次自动熔断。
  - 修复 `stripJsonc` 尾逗号清理误伤 JSON 字符串内部 `, }` / `, ]` 的问题，新创建的含令牌配置文件默认使用 `0600` 权限，编辑上游 MCP 变更连接配置时自动清除过期的 `authRequired` 与 `lastProbeError` 状态。
  - 修复 Codex Desktop Shadow DOM 环境下通过 `root.getRootNode().activeElement` 恢复输入焦点，优化 `el("select", { value })` 延后至 `<option>` 挂载完成后同步选中值，并防止超窄屏端点地址芯片溢出。

## 0.3.2 - 2026-12-06

- **插件原生化视觉与层级优化**：
  - 严格基于 CodexHost 宿主变量（`--cx-page-*`）通过 `color-mix()` 派生表层底色、语义徽章、柔和阴影与焦点环，确保在 Desktop（Shadow DOM）与 Web 亮暗双主题下如原生界面般融合。
  - 头部与导航收拢为紧凑分段控制条并附带资源/日志数量角标，顶部「智能导入」突出柔和强调态，智能导入弹窗内的「调用会话智能解析」与 Agent 选择器合为一体化组合控件（Split Pill）。
  - 分类侧栏微操作按钮改为悬停/选中态显现并支持吸顶，确保 820px 插件窄窗内完整展示分类名称；资源卡片按钮按主次分层（幽灵按钮 + 图标按钮 + 细竖线），定制精致下拉箭头与毛玻璃弹窗入场动效，并更新插件市场预览图。

## 0.3.1 - 2026-12-06

- **会话解析稳定性与安全加固**：
  - 为 `overview` 常规读写中的 CodexHost 会话探测增加 15 秒 TTL 缓存与并发合并，避免常规 CRUD 被阻塞；打开「智能导入」或点击「重新检测」仍强制实时探测。
  - 使用带字符串与转义感知的平衡大括号 JSON 扫描器替代朴素截取，彻底解决回复前文含 `/v1/orders/{orderId}` 路径占位符导致的解析失败。
  - 增加远程 MCP 的 `http(s)://` 严格校验、内嵌 `stdio` 命令行自动拆分（如 `npx -y ...`），以及 `stdio` 启动参数占位符（支持 `--flag=` 与 `Bearer ` 前缀）识别与一键回填。
  - 前端轮询改用非重入链式 `setTimeout` 与确定性错误即停 / 连续失败熔断；后端 `poll()` 防 `cancel()` 竞态并增加 10 分钟超时自动取消；解析临时隔离目录改用实例级 `0700` 随机目录（`mkdtemp`）并在停用时自动清理；文档抓取限制 512 KiB 并拒绝二进制内容；统一从 `manifest.json` 读取版本号。

## 0.3.0 - 2026-12-06

- **零配置 CodexHost 会话智能导入**：移除设置页与智能导入弹窗中冗余的自定义 OpenAI 兼容 AI 网关表单（Base URL / API Key / Model）。插件自动发现运行中的 CodexHost 本地会话通道（`cli-credentials.json`），列出当前可用的会话 Agent（Harness），一键发起只读解析会话，支持实时进度展示、复制会话链接、随时取消，并自动回填候选 MCP/API 与密钥占位符填空表。
- **凭据安全校验与目录隔离**：严格校验同用户 `0600` 权限、非符号链接、本地回环地址与存活 PID，并在独立空工作目录中运行解析会话，防止读取网关本地密钥文件。

## 0.2.0 - 2026-12-05

- **智能快捷导入**：支持粘贴文档网址（含 GitHub 仓库）、整段 Markdown、命令行（`claude mcp add`、`codex mcp add`、`npx`、`uvx`）、cURL 或 JSON，本地快速提取候选 MCP / HTTP API 并生成密钥占位符填空表。
- **纯 Node 远程 MCP OAuth 2.1 实时浏览器授权**：支持 HTTP 401 自动识别、RFC 9728 / RFC 8414 / RFC 7591（DCR）+ PKCE S256 浏览器登录与本地回环回调、非 DCR 平台手动 Client ID 与固定回调端口兜底、按上游隔离的令牌存储（`oauth-tokens.json`）、后台与 401 时静默刷新续期，以及授权后自动探测工具清单。

## 0.1.0 - 2026-12-05

- **MCP 聚合网关（MCP Unified Gateway）首个正式版发布**（遵循 CodexHost `manifestVersion: 2` 规范，Desktop + Web 跨端、零外部依赖）。
- 提供本机唯一 Streamable HTTP MCP 网关（总入口 `/mcp` 支持渐进式 4 元工具懒加载与全量直出模式，同时提供分类直连端点 `/mcp/c/<slug>`）。
- 完整支持自定义分类、上游 MCP（`stdio` / `Streamable HTTP` / `SSE` + `mcpServers` JSON 批量导入）、自定义 HTTP API 工具（表单 / cURL 自动解析 / OpenAPI 3 批量导入）、单工具级覆写开关与本机 AI 客户端同步目标的全套增删查改（CRUD）。
- 支持一键复制 Claude Code / Codex TOML / Cursor / Antigravity / 通用 HTTP JSON / Claude Desktop / 群聊调用指引，支持注释保留型 Codex TOML 写入与自动备份还原，内置在线工具试跑台、调用审计日志与自定义数据目录迁移。
