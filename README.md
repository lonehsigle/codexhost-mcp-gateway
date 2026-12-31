<div align="center">
  <img src="assets/icon.png" alt="MCP Unified Gateway" width="80" height="80" />
  <h1>MCP Unified Gateway（MCP 聚合网关）</h1>
  <p><strong>把 MCP、HTTP API、本地 CLI、RSS/Atom/Reddit 订阅源与 Agent Skills 自由分类，聚合为本地唯一 MCP 网关的 CodexHost Desktop &amp; Web 跨端插件</strong></p>
</div>

---

**MCP Unified Gateway** 遵循 CodexHost `manifestVersion: 2` 规范（零外部依赖、纯 Node 22 ESM），在共享 Host 单实例后端中运行一个本地 Streamable HTTP MCP 网关，让你把上游 MCP、HTTP API、本地 CLI 和订阅源统一归类治理，对外只暴露**唯一 1 个本地 MCP 地址**。

![分类与工具工作台](assets/preview-catalog.png)

## 核心特性

- **唯一本地 MCP，不撑爆上下文**
  - **总入口（`/mcp`）**：默认采用渐进式发现模式，仅向模型暴露 4 个元工具（`hub_list_categories`、`hub_search_tools`、`hub_describe_tool`、`hub_call_tool`），无论聚合几十还是几百个工具，上下文固定只占几百 token；也可切换为全量原生直出模式。
  - **分类直连入口（`/mcp/c/<slug>`）**：为每个自定义分类自动生成专属直连 MCP 端点，直接原生透传该分类下的启用工具。
  - **单上游直连入口（`/mcp/u/<id-or-slug>`）**：为任意单个上游 MCP 自动生成严格隔离的专属直连端点，方便精细授权给特定 Agent。
  - **热更新零重启 & `stdio` 空闲休眠**：在插件界面增删改分类、MCP 或 API 后立即生效；内置上游 `stdio` 子进程空闲自动休眠回收（默认 600 秒，可配置），大幅节省本机常驻内存。
- **MCP Tool Annotations 透传、只读安全模式与结果智能压缩省流**
  - 完整透传上游 MCP 2025-03-26 标准工具注解（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`），并为 HTTP API、CLI、RSS 与 Skills 自动推导语义注解，卡片与抽屉直观标注「只读 / 高危」徽章。
  - 支持一键开启**全局只读安全模式**，或在单次请求传入 `X-MCP-Read-Only: 1` 动态启用，严格拦截写入、删除与本地 CLI 工具调用。
  - 内置零依赖**工具输出智能压缩引擎**（可一键选择 `关闭 / 16K / 32K / 64K` 或自定义字符上限）：超限时对 JSON 执行保结构裁剪（保持合法可解析 JSON），对长文本保留头尾并省略中间，在调试台与 `/health` 实时统计省流字符与估算 Token。
- **按名称搜索一键接入 + 官方 MCP Registry + 22 款精选预设**
  - 点击顶部 **添加 MCP**（或按快捷键 `N`）即在右侧滑出抽屉展示 22 款高频精选预设（Context7、DeepWiki、Playwright、GitHub、Notion、Stripe、PostgreSQL、Tavily 等），同时实时检索官方 `registry.modelcontextprotocol.io`（自动 `version=latest`、官方优先排序与离线降级）。
  - 搜索框直接粘贴远程 MCP URL、`@scope/pkg`、npm/PyPI 链接或 GitHub `owner/repo` 即可智能识别并一键预填或直接加入；手动表单 `stdio` 启动命令框支持粘贴单行完整命令自动拆解。
- **单工具即时开关、Token 省流估算与安全诊断**
  - 在卡片与右侧「探测结果与工具清单」抽屉中直接通过开关启用/禁用任意单个工具，实时展示单工具 Token 估算、禁用节省及渐进式模式每轮节省的上下文 Token，支持一键「全部启用」。
  - 自动检测未定义的 `${ENV_VAR}` 环境变量并在卡片右上角给出告警徽章；全量配置导出默认勾选 `<REDACTED>` 脱敏防止意外泄露密钥；自动备份支持恢复前在线查看完整快照源码。
- **CodexHost Web 一级侧边栏直达 + Desktop 跨端页面 + 键盘快捷键**
  - 同时声明 `web`（通过 `api.panels.register({ placement: "main" })` 挂载至 CH Web 左侧一级导航栏）与 `page`（Codex Desktop 插件页面）双入口；支持 `/` 搜索、`N` 新增 MCP、`R` 刷新、`Esc` 关闭抽屉。
- **Skills 多源聚合市场与统一 MCP 输出中心（固定 3 工具 + 原生 MCP Prompts）**
  - 内置「Skills 聚合市场」一级标签页，汇聚**内置精选离线市场**、`skills.sh` 开放目录、GitHub 官方仓库（`anthropics/skills`、`openai/skills`、`vercel-labs/agent-skills`）以及自定义 GitHub / JSON 索引源；支持直接粘贴仓库或 `SKILL.md` 链接智能识别、安装前只读预览与一键更新同步。
  - 支持一键扫描收拢本机各 AI 客户端目录（`~/.claude/skills`、`~/.codex/skills`、`~/.cursor/skills`、`~/.agents/skills` 等）中已有的 Skills，并内置右侧抽屉在线编辑 `SKILL.md` 与附属参考/模板文件（托管于 `<activeDataDir>/skills/<skillId>/`）。
  - 无论安装多少个 Skills，对外恒定仅暴露 **3 个安全只读聚合工具**（`skills_list`、`skills_get`、`skills_read_file`，内置路径与符号链接防逃逸沙箱）与 **原生 MCP Prompts（`skill_<slug>`）**；分类直连端点 `/mcp/c/<slug>` 严格执行分类作用域硬隔离，无 Skill 的分类零污染，供任意支持 MCP 的单聊/群聊 Agent 按需懒加载使用。
- **模式 A 零依赖 RSS / Atom / JSON Feed / Reddit 聚合与分类硬隔离**
  - 无论在网关内管理多少条 RSS 订阅源，对外恒定仅暴露 3 个精炼聚合工具（`rss_list_feeds`、`rss_fetch_feeds`、`rss_fetch_item`），支持单工具即时开关与在线调试台试跑；
  - 纯 Node 零依赖解析 RSS 2.0、Atom 1.0、JSON Feed 1.1 与 Reddit 公开 `.json`（带点赞/评论/Flair，失败自动回退 `.rss`），支持按需拉取 + 内存 TTL 缓存（不存文章库）、`${ENV_VAR}` 私有源请求头托管、SSRF 安全防护与 OPML 批量导入/导出；
  - 分类直连端点 `/mcp/c/<slug>` 强制锁定分类作用域：无 RSS 源的分类零工具污染，有 RSS 源的分类严格隔离在当前分类下，供各单聊/群聊 Agent 或自定义应用按分类自由调度。
- **MCP、HTTP API、CLI 和 RSS 统一接入、本机一键收拢与右侧抽屉工作台**
  - **本地 CLI**：将一个非交互式命令配置为一个 MCP 工具，自动识别必填参数，支持分类、启停、别名和调试台试跑。程序在 CodexHost 后端所在的机器上运行。
  - **本机已有 MCP 一键扫描导入**：自动扫描本机已安装的各 AI 客户端配置文件，按指纹合并去重并标注来源，一键将分散的 MCP 收拢进聚合网关统一归类；自动展开 VS Code `${userHome}` 变量，并自动跳过厂商内置 MCP（如 Codex `node_repl`）与本网关/CodexHost 本地回环条目防套娃。
  - **上游 MCP**：支持 `stdio`、`Streamable HTTP`、`SSE`，内置带行号代码编辑器与实时识别预览的 JSON 批量导入（附官方 MCP Registry / MCP.so 目录入口）、`stdio` 路径预检诊断、单条与批量并发探测拉取 `tools/list`、右侧滑出「探测结果与工具清单」抽屉，以及**单工具级独立归类、别名覆写与高危工具开关**。
  - **自定义 HTTP API**：支持路径参数 `{param}`、Query、JSON/模板 Body、Bearer / API-Key / Basic 鉴权，内置**粘贴 cURL 一键自动解析**与 **OpenAPI 3.x / Swagger JSON 批量导入**。
  - **自由分类与智能筛选**：任意新建、编辑（名称、Slug、描述、标签色、启停）、删除分类；工作台支持「全部 / 需要处理」计数筛选、类型/启停筛选与即时搜索。
- **一键复制配置、25+ AI 客户端主从分栏同步 & 项目级配置一键写入**
  - 支持针对总入口、任意分类或任意单个上游（`/mcp/u/<slug>`），一键复制 **Claude Code CLI**、**Codex `config.toml`**、**Cursor / Antigravity / 通用 HTTP JSON**、**Claude Desktop（`mcp-remote`）** 与 **群聊 / 群记忆快捷调用指引**。
  - 内置 **25 个主流 AI 客户端目标**（Codex、Claude Code、Antigravity、Cursor、VS Code、Claude Desktop、Gemini CLI、OpenCode、GitHub Copilot CLI、Grok、Pi、Oh My Pi `omp`、CodeBuddy、Qwen Code、Kiro CLI、Kimi Code、WorkBuddy、WorkBuddy CN、Qoder、Qoder CN、ZCode、Devin CLI、Hermes、DeepSeek Desktop、DeepSeek Web）并支持自定义目标；采用左列表右详情主从分栏视图，支持行内路径编辑/恢复默认、带行号原生配置只读预览、TOML/YAML 注释保留型局部写入、VS Code JSONC 元数据保留，以及每次写入前自动备份与一键还原。
  - 内置**项目级 MCP 配置一键写入**：指定任意代码仓库目录，即可多选一键写入或移除 `.mcp.json`、`.cursor/mcp.json`、`.vscode/mcp.json`、`.codex/config.toml` 与 `opencode.json`（支持自动备份原文件）。
- **自定义数据存放位置、可观测性指标 & 在线调试台**
  - 支持在「网关与存储」页面自由指定本地存放目录（支持 `~` 路径），一键迁移已有配置、OAuth 令牌与备份，或随时恢复默认目录。
  - 「调试与日志」内置 4 项实时可观测性卡片（总调用数、成功率、平均耗时、输出压缩省流字符与活跃 `stdio` 连接数）、按状态（全部/成功/失败）与关键词筛选审计日志，`/health` 同步暴露完整运行指标；上游 API Key 与 OAuth 令牌全部封存在本地网关内，不向外部 AI 配置文件泄露真实密钥。
- **小白友好「智能导入」+ 零配置 CodexHost 会话智能解析**
  - 粘贴任意接口文档链接（含 GitHub 仓库）、整段 Markdown / 命令行（`claude mcp add` / `codex mcp add` / `npx` / `uvx`）/ cURL / JSON，支持本地规则秒级提取候选 MCP 与 HTTP API，并自动标出 `<YOUR_API_KEY>` 等占位符生成傻瓜填空表；
  - 遇到纯自然语言或复杂文档时，**无需填写任何 AI 网关、Base URL 或 API Key**，直接点击「调用会话智能解析」即可复用当前 CodexHost 已就绪的会话 Agent（全面兼容 CodexHost v0.70.0 全部 27 款内置 Harness，支持下拉切换、查看实时进度与待答问题、Desktop/Web 双端一键打开解析会话、复制会话链接或随时取消），解析完成后自动回填候选列表与密钥填空表。
- **远程 MCP 实时浏览器 OAuth 2.1 授权与自动续期**
  - 探测远程 MCP 遇到 HTTP 401 时自动识别并弹出浏览器登录授权（纯 Node 实现 RFC 9728 / RFC 8414 / RFC 7591 + PKCE S256）；不支持动态注册的平台自动提供固定回环回调地址与手动 Client ID 表单；授权完成后自动拉取工具清单，并在后台及 401 时静默刷新续期，一次登录全端与群聊共享。

![一键分发与 22+ AI 客户端主从分栏同步](assets/preview-targets.png)

![零配置 CodexHost 会话智能导入](assets/preview-smart-import.png)

![深色模式与右侧滑出工具清单抽屉](assets/preview-dark-drawer.png)

## 安装与使用

### 方式一：从 CodexHost 插件中心导入 Release ZIP

1. 在 [Releases](https://github.com/lonehsigle/codexhost-mcp-gateway/releases/latest) 下载 `mcp-gateway-<version>.zip`；
2. 打开 CodexHost Desktop（「设置 → 插件」）或 Web（「插件」），点击 **导入插件** 并选择该 ZIP；
3. 启用后点击 **打开页面** 即可使用。

### 方式二：本地打包与测试（Node 22+，零外部依赖）

```bash
# 打包为 CodexHost 可导入的 .zip（输出至 dist/mcp-gateway-<version>.zip）
node scripts/pack.mjs

# 运行全部自动化测试
node --test test/gateway.test.mjs
```

### 查找工具和刷新清单

从旧版本升级后，在「分类与工具」里对需要更新的上游点击「探测工具」，或用「批量探测」刷新已启用的上游。现有分类、别名和开关继续生效。展开卡片可预览前 25 个工具，点击「工具详情」可按原名、别名或描述搜索并翻页。详情页的全部启用操作作用于整个上游，包括当前搜索未显示的工具。

- 网关会按 `tools/list` 返回的 `nextCursor` 依次读取各页，遇到同名工具时保留第一次出现的定义。一次清单探测共用上游配置的超时时间，初始化另计。单个上游最多读取 256 页、10,000 个不同工具和累计 16 MiB 的结果，单次 HTTP 响应仍限 4 MiB。
- 中途失败、游标重复、数据格式错误或超出限制时，网关会报告错误并保留上次完整清单。成功返回空清单会清除旧工具。更改上游 URL、传输方式、请求头、启动命令、参数、环境变量或工作目录后，请重新探测。
- 渐进模式下，首次调用 `hub_search_tools` 可以传入 `{"category":"ops","query":"log","limit":30}`。返回的 `count` 是当前页数量，`total` 是匹配总数。如果 `nextOffset` 为 `30`，下一次用 `{"category":"ops","query":"log","limit":30,"offset":30}`，直到 `nextOffset` 为 `null`。每页默认 30 个，最多 100 个。修改筛选条件或刷新工具清单后，从第一页重新查询。

### 将本地 CLI 接入网关

在「分类与工具」中点 **添加 CLI**。以 macOS 或 Linux 上的 `printf` 为例，名称填 `echo_text`，可执行文件填 `printf`，参数填 `["%s", "{text}"]`。确认命令后勾选「允许网关调用此命令」，点击「保存并启用」。在卡片点「试跑」，输入 `{"text":"hello world"}`，运行后应看到 `hello world`。

- 参数可以每行一个，也可以填 JSON 字符串数组。`{text}` 和 `--name={text}` 会生成必填字符串参数 `text`，重复使用只需传一次。调用者不能指定其他参数、程序、工作目录或环境变量。若位置参数可能以 `-` 开头，请在支持的命令中先放一个固定的 `--`。
- 可执行文件可填写绝对路径。工作目录支持 `~`。子进程只继承基本路径、语言、用户目录和临时目录等环境配置，其他变量请用 `KEY=${ENV_VAR}` 显式传入。调用者提供的字符串不会展开环境变量。
- 每次调用启动一个进程，标准输入关闭，标准输出和错误输出以文本返回。退出码非零时返回 MCP 工具错误。默认超时 20 秒，可设为 1 到 120 秒。两路输出合计上限 512 KiB，最多同时运行 8 个 CLI 进程。

## 安全说明

- `backend/upstream-mcp.mjs` 和 `backend/upstream-cli.mjs` 通过 `spawn` 启动用户配置的本地程序，不经 shell 拼接命令。新建和导入的 CLI 默认停用。启用前请检查固定参数及程序如何处理输入，避免让调用者提供可执行脚本、任意子命令或敏感文件路径。
- CLI 使用宿主账户权限运行，程序输出会返回给调用者。请保持网关鉴权开启，仅接入可信程序。CLI 审计日志省略参数值和输出。默认导出会脱敏常见凭据字段，分享配置前仍需检查自定义参数和环境变量。
- 所有前端页面代码（`page/`、`shared/`）均为零依赖纯 ESM，不含 `eval`、`new Function` 或任何子进程调用。
- 本地聚合网关默认仅监听 `127.0.0.1` 并启用高熵随机 Bearer Token 校验。

## License

[LGPL-3.0](LICENSE)
