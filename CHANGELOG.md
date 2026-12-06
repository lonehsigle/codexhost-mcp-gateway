# 更新日志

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
