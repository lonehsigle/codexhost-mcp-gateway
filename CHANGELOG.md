# 更新日志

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
