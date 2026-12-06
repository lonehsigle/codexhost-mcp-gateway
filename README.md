<div align="center">
  <img src="assets/icon.png" alt="MCP Unified Gateway" width="80" height="80" />
  <h1>MCP Unified Gateway（MCP 聚合网关）</h1>
  <p><strong>把市面上任意 MCP 与 HTTP API 自由分类，聚合为本地唯一 MCP 网关的 CodexHost Desktop &amp; Web 跨端插件</strong></p>
</div>

---

**MCP Unified Gateway** 遵循 CodexHost `manifestVersion: 2` 规范（零外部依赖、纯 Node 22 ESM），在共享 Host 单实例后端中运行一个本地 Streamable HTTP MCP 网关，让你把分散在各处的上游 MCP 和普通 HTTP API 统一归类治理，对外只暴露**唯一 1 个本地 MCP 地址**。

![分类与工具工作台](assets/preview-catalog.png)

## 核心特性

- **唯一本地 MCP，不撑爆上下文**
  - **总入口（`/mcp`）**：默认采用渐进式发现模式，仅向模型暴露 4 个元工具（`hub_list_categories`、`hub_search_tools`、`hub_describe_tool`、`hub_call_tool`），无论聚合几十还是几百个工具，上下文固定只占几百 token；也可切换为全量原生直出模式。
  - **分类直连入口（`/mcp/c/<slug>`）**：为每个自定义分类自动生成专属直连 MCP 端点，直接原生透传该分类下的启用工具。
  - **热更新零重启**：在插件界面增删改分类、MCP 或 API 后，所有已接入的单聊与群聊 Agent 立刻生效。
- **任意 MCP + 任意 HTTP API 统一接入、本机一键收拢与右侧抽屉工作台**
  - **本机已有 MCP 一键扫描导入**：自动扫描本机已安装的各 AI 客户端配置文件，按指纹合并去重并标注来源，一键将分散的 MCP 收拢进聚合网关统一归类；自动展开 VS Code `${userHome}` 变量，并自动跳过厂商内置 MCP（如 Codex `node_repl`）与本网关/CodexHost 本地回环条目防套娃。
  - **上游 MCP**：支持 `stdio`、`Streamable HTTP`、`SSE`，内置带行号代码编辑器与实时识别预览的 JSON 批量导入（附官方 MCP Registry / MCP.so 目录入口）、`stdio` 路径预检诊断、单条与批量并发探测拉取 `tools/list`、右侧滑出「探测结果与工具清单」抽屉，以及**单工具级独立归类、别名覆写与高危工具开关**。
  - **自定义 HTTP API**：支持路径参数 `{param}`、Query、JSON/模板 Body、Bearer / API-Key / Basic 鉴权，内置**粘贴 cURL 一键自动解析**与 **OpenAPI 3.x / Swagger JSON 批量导入**。
  - **自由分类与智能筛选**：任意新建、编辑（名称、Slug、描述、标签色、启停）、删除分类；工作台支持「全部 / 需要处理」计数筛选、类型/启停筛选与即时搜索。
- **一键复制配置 & 22+ AI 客户端主从分栏同步（含自动备份与原生配置预览）**
  - 支持针对总入口或任意分类，一键复制 **Claude Code CLI**、**Codex `config.toml`**、**Cursor / Antigravity / 通用 HTTP JSON**、**Claude Desktop（`mcp-remote`）** 与 **群聊 / 群记忆快捷调用指引**。
  - 内置 **22 个主流 AI 客户端目标**（Codex、Claude Code、Antigravity、Cursor、VS Code、Claude Desktop、Gemini CLI、OpenCode、GitHub Copilot CLI、Grok、Pi、Oh My Pi `omp`、CodeBuddy、Qwen Code、Kiro CLI、Kimi Code、WorkBuddy、Qoder、Qoder CN、ZCode、Devin CLI、Hermes）并支持自定义目标；采用左列表右详情主从分栏视图，支持行内路径编辑/恢复默认、带行号原生配置只读预览、TOML/YAML 注释保留型局部写入、VS Code JSONC 元数据保留，以及每次写入前自动备份与一键还原。
- **自定义数据存放位置 & 在线调试台**
  - 支持在「网关与存储」页面自由指定本地存放目录（支持 `~` 路径），一键迁移已有配置、OAuth 令牌与备份，或随时恢复默认目录。
  - 内置工具试跑调试台与网关调用审计日志，上游 API Key 与 OAuth 令牌全部封存在本地网关内，不向外部 AI 配置文件泄露真实密钥。
- **小白友好「智能导入」+ 零配置 CodexHost 会话智能解析**
  - 粘贴任意接口文档链接（含 GitHub 仓库）、整段 Markdown / 命令行（`claude mcp add` / `codex mcp add` / `npx` / `uvx`）/ cURL / JSON，支持本地规则秒级提取候选 MCP 与 HTTP API，并自动标出 `<YOUR_API_KEY>` 等占位符生成傻瓜填空表；
  - 遇到纯自然语言或复杂文档时，**无需填写任何 AI 网关、Base URL 或 API Key**，直接点击「调用会话智能解析」即可复用当前 CodexHost 已就绪的会话 Agent（支持下拉切换 Harness、查看实时进度、复制会话链接或随时取消），解析完成后自动回填候选列表与密钥填空表。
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

## 安全说明

- 仅 `backend/upstream-mcp.mjs` 在用户显式配置了 `stdio` 类型上游 MCP 时使用 `node:child_process` 的 `spawn` 启动对应本地 MCP 进程（不使用 `shell: true`，扩展禁用或卸载时自动清理子进程）。
- 所有前端页面代码（`page/`、`shared/`）均为零依赖纯 ESM，不含 `eval`、`new Function` 或任何子进程调用。
- 本地聚合网关默认仅监听 `127.0.0.1` 并启用高熵随机 Bearer Token 校验。

## License

[MIT](LICENSE)
