/**
 * Zero-dependency Skills Marketplace Aggregation Engine, Local Managed Storage,
 * Local Client Skills Scanner, and Safe Read-Only Delivery Engine.
 *
 * Design principles:
 * - Pure Node 22 ESM, zero external packages.
 * - Multi-source marketplace aggregation (Builtin Curated + skills.sh + GitHub repos + custom JSON index)
 *   with short-lived in-memory TTL cache, bounded HTTP reads, SSRF guard, and offline fallback.
 * - Local managed storage under `<activeDataDir>/skills/<skillId>/` keeping `gateway-state.json` compact,
 *   offline-ready, editable, and migratable.
 * - Strict sandboxed path resolution for `skills_read_file` preventing path traversal and symlink escapes.
 */

import dns from "node:dns/promises";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { resolveEnvPlaceholders, slugify } from "../shared/models.mjs";
import { readBoundedJson, readBoundedText } from "./http-utils.mjs";
import { atomicWriteText } from "./store.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

const FETCH_TIMEOUT_MS = 10_000;
const MARKET_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_MARKET_CACHE_ENTRIES = 60;
const MAX_REMOTE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_MD_BYTES = 256 * 1024;
const MAX_SINGLE_FILE_BYTES = 256 * 1024;
const MAX_PACKAGE_FILES = 30;
const MAX_PACKAGE_TOTAL_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;

const BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|tar|gz|tgz|7z|rar|woff2?|ttf|otf|eot|mp3|mp4|wav|mov|avi|exe|dll|so|dylib|bin|wasm|sqlite|db)$/i;

export const DEFAULT_SKILLS_USER_AGENT = `CodexHost-MCP-Gateway/${PLUGIN_VERSION} (+https://github.com/lonehsigle/codexhost-mcp-gateway)`;

export const DEFAULT_SKILL_SOURCES = [
  {
    id: "builtin-curated",
    name: "Built-in Curated",
    nameZh: "内置精选市场",
    type: "builtin",
    enabled: true,
    builtin: true,
    description: "Offline-ready curated high-value agent skills with templates & checklists",
    descriptionZh: "开箱即用、离线可用的高频高质量精选 Skills（含配套检查清单与模板）",
  },
  {
    id: "skills-sh",
    name: "skills.sh",
    nameZh: "skills.sh 开放目录",
    type: "skills-sh",
    url: "https://skills.sh",
    enabled: true,
    builtin: true,
    description: "Open Agent Skills directory (skills.sh)",
    descriptionZh: "skills.sh 社区开放 Agent Skills 实时检索目录",
  },
  {
    id: "github-anthropics",
    name: "anthropics/skills",
    nameZh: "Anthropic 官方 Skills",
    type: "github",
    repo: "anthropics/skills",
    branch: "main",
    subpath: "",
    enabled: true,
    builtin: true,
    description: "Official Anthropic Agent Skills repository on GitHub",
    descriptionZh: "GitHub 上的 Anthropic 官方 Skills 仓库",
  },
  {
    id: "github-openai",
    name: "openai/skills",
    nameZh: "OpenAI Skills 仓库",
    type: "github",
    repo: "openai/skills",
    branch: "main",
    subpath: "",
    enabled: true,
    builtin: true,
    description: "OpenAI curated Agent Skills repository on GitHub",
    descriptionZh: "GitHub 上的 OpenAI Skills 仓库",
  },
  {
    id: "github-vercel",
    name: "vercel-labs/agent-skills",
    nameZh: "Vercel Agent Skills",
    type: "github",
    repo: "vercel-labs/agent-skills",
    branch: "main",
    subpath: "",
    enabled: true,
    builtin: true,
    description: "Vercel Labs React / Next.js / Web engineering skills",
    descriptionZh: "Vercel Labs 前端与工程实践 Skills 仓库",
  },
];

export const BUILTIN_SKILL_PRESETS = [
  {
    id: "preset:code-review-pro",
    slug: "code-review-pro",
    name: "Code Review Pro",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "engineering",
    tags: ["review", "quality", "security", "git"],
    triggers: ["code review", "review PR", "审查代码", "PR 评审"],
    description: {
      en: "Structured code review focused on correctness, security, edge cases, and maintainability with severity ratings.",
      "zh-CN": "聚焦正确性、安全性、边界条件与可维护性的结构化代码审查专家，按严重级别输出可落地的修改建议。",
    },
    content: `---
name: Code Review Pro
description: Structured code review focused on correctness, security, edge cases, and maintainability with severity ratings.
version: 1.0.0
author: gateway-curated
tags: [review, quality, security, git]
triggers: [code review, review PR, 审查代码, PR 评审]
---

# Code Review Pro

When asked to review a diff, pull request, or set of files, execute a disciplined multi-pass review instead of superficial style comments.

## Review Workflow

1. **Understand Intent First**
   - Summarize the change scope, affected modules, and expected invariants in 2-3 sentences before pointing out issues.
   - Identify public API, schema, migration, or configuration contract changes.
2. **Correctness & Edge Cases Pass**
   - Check null/undefined/empty collection handling, off-by-one boundaries, timezone/encoding assumptions, and race conditions.
   - Verify error paths: are failures propagated with context, cleaned up properly, and safe to retry?
3. **Security & Data Safety Pass**
   - Check input validation, authn/authz enforcement, injection vectors (SQL/shell/XSS/SSRF/path traversal), and secret leakage in logs.
4. **Performance & Resource Pass**
   - Flag N+1 queries, unbounded memory growth, missing timeouts, or blocking I/O on hot paths.
5. **Maintainability & Tests Pass**
   - Confirm critical paths and regressions have deterministic tests. Avoid bikeshedding formatting handled by linters.

## Output Format

Group findings by severity:
- **Blocker (P0)**: Bugs, security flaws, data loss risks — must fix before merge.
- **Major (P1)**: Significant reliability, performance, or contract issues.
- **Minor (P2)**: Clarity, simplification, or defensive hardening suggestions.

For each finding include: file & line reference, concrete failure scenario, and a concise suggested fix.
See \`references/review-checklist.md\` for the quick verification matrix.
`,
    files: {
      "references/review-checklist.md": `# Code Review Quick Checklist

- [ ] Input validation & boundary checks (empty, huge, malformed, unicode)
- [ ] Authentication & authorization verified at server boundary
- [ ] No secrets, tokens, or PII written to logs or error payloads
- [ ] External network / file operations have timeouts and size limits
- [ ] Partial failures leave state consistent (atomic writes / transactions)
- [ ] Tests cover both happy path and regression edge cases
`,
    },
  },
  {
    id: "preset:systematic-debugging",
    slug: "systematic-debugging",
    name: "Systematic Debugging",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "engineering",
    tags: ["debugging", "root-cause", "troubleshooting"],
    triggers: ["debug", "bug", "investigate", "排查问题", "定位根因"],
    description: {
      en: "Hypothesis-driven root-cause debugging protocol that avoids shotgun fixes and verifies fixes with regression tests.",
      "zh-CN": "基于假设验证的系统化根因调试协议，杜绝盲目试错，用最小复现与回归测试闭环问题。",
    },
    content: `---
name: Systematic Debugging
description: Hypothesis-driven root-cause debugging protocol that avoids shotgun fixes and verifies fixes with regression tests.
version: 1.0.0
author: gateway-curated
tags: [debugging, root-cause, troubleshooting]
triggers: [debug, bug, investigate, 排查问题, 定位根因]
---

# Systematic Debugging

Never apply speculative fixes before isolating the root cause. Follow this 4-phase loop strictly.

## Phase 1: Reproduce & Bound
- Capture the exact error message, stack trace, environment, and input payload.
- Build the smallest deterministic reproduction (unit test, CLI invocation, or minimal script).
- Identify the boundary between working state and failing state.

## Phase 2: Form Ranked Hypotheses
- List 2-3 falsifiable hypotheses explaining *all* observed symptoms.
- Identify the single cheapest observation (log line, assertion, git bisect, or debugger check) that distinguishes them.

## Phase 3: Trace to Root Cause
- Trace backward from the failure symptom to the origin where invalid data or state first enters.
- Distinguish **proximate trigger** from **root cause** (do not silence symptoms with broad try/catch).

## Phase 4: Minimal Fix & Regression Lock
- Implement the cleanest fix at the root cause.
- Add an automated test that fails before the fix and passes after.
- Run the surrounding test suite to ensure zero side effects.

Reference \`references/debug-protocol.md\` for common failure-class checklists.
`,
    files: {
      "references/debug-protocol.md": `# Common Failure Classes

1. **State / Race**: Async ordering, stale closures, unawaited promises, shared mutable caches.
2. **Boundary / Encoding**: Path separators, URL encoding, UTF-8 byte vs char length, timezone shifts.
3. **Config / Env**: Missing env vars, shadowed overrides, stale build artifacts.
4. **Network / IO**: Redirects, partial reads, missing Content-Type, connection reuse.
`,
    },
  },
  {
    id: "preset:api-design-architect",
    slug: "api-design-architect",
    name: "API Design Architect",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "architecture",
    tags: ["api", "rest", "openapi", "backend"],
    triggers: ["design API", "REST", "OpenAPI", "接口设计"],
    description: {
      en: "Design consistent, backward-compatible HTTP/REST APIs with clear resource modeling, pagination, error contracts, and idempotency.",
      "zh-CN": "设计一致、向后兼容的 HTTP/REST API，涵盖资源建模、分页、错误契约、幂等性与 OpenAPI 规范。",
    },
    content: `---
name: API Design Architect
description: Design consistent, backward-compatible HTTP/REST APIs with clear resource modeling, pagination, error contracts, and idempotency.
version: 1.0.0
author: gateway-curated
tags: [api, rest, openapi, backend]
triggers: [design API, REST, OpenAPI, 接口设计]
---

# API Design Architect

Use these principles whenever designing or evolving HTTP endpoints and schemas.

## Core Guidelines
- **Resource-Oriented URLs**: Plural nouns (\`/v1/orders/{orderId}\`), avoid verbs in paths except explicit state transitions (\`POST /v1/orders/{id}:cancel\`).
- **Predictable Envelopes & Errors**: Use standard HTTP status codes (\`400/401/403/404/409/422/429/500\`) and a uniform machine-readable error payload (\`code\`, \`message\`, \`details\`, \`requestId\`).
- **Cursor Pagination**: Prefer cursor-based pagination (\`cursor\`, \`limit\`, \`nextCursor\`) for mutable collections; cap \`limit\` strictly.
- **Idempotency**: Support \`Idempotency-Key\` on non-idempotent mutations (payments, job creation, webhook triggers).
- **Evolution Without Breaking Clients**: Only add optional fields; never repurpose existing fields or tighten validation without versioning.

Consult \`templates/openapi-checklist.md\` before finalizing any contract.
`,
    files: {
      "templates/openapi-checklist.md": `# API Contract Checklist

- [ ] Request & response schemas have explicit required fields and types
- [ ] All list endpoints enforce max page size and deterministic sort order
- [ ] Auth scheme (Bearer / API Key / OAuth2 scopes) documented per endpoint
- [ ] Rate-limit headers and retry guidance defined
- [ ] Examples included for both success (2xx) and error (4xx) responses
`,
    },
  },
  {
    id: "preset:frontend-ui-craft",
    slug: "frontend-ui-craft",
    name: "Frontend UI Craft",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "frontend",
    tags: ["frontend", "css", "ui", "accessibility"],
    triggers: ["UI", "frontend", "CSS", "页面设计", "前端样式"],
    description: {
      en: "Craft crisp, responsive, accessible web interfaces with coherent design tokens, dark mode parity, and zero layout jitter.",
      "zh-CN": "打造克制清晰、响应式、无障碍且亮暗主题一致的高质感 Web 界面，消除视觉拥挤与布局抖动。",
    },
    content: `---
name: Frontend UI Craft
description: Craft crisp, responsive, accessible web interfaces with coherent design tokens, dark mode parity, and zero layout jitter.
version: 1.0.0
author: gateway-curated
tags: [frontend, css, ui, accessibility]
triggers: [UI, frontend, CSS, 页面设计, 前端样式]
---

# Frontend UI Craft

Apply these standards when designing or polishing web UI components and pages.

## Visual & Layout Discipline
- **Token-First Styling**: Drive colors, radii, borders, and elevations from semantic CSS custom properties so light & dark modes stay balanced automatically.
- **Hierarchy & Rhythm**: Limit each view to 1 primary accent action; separate secondary and destructive actions visually. Maintain consistent spacing scale (4/8/12/16/24px).
- **No Layout Shift**: Reserve space for loading skeletons, badges, and status indicators; clamp long URLs/titles with \`text-overflow: ellipsis\` and \`min-width: 0\`.
- **Interactive States**: Every clickable control needs distinct hover, active, focus-visible, and disabled states.
- **Accessibility**: Proper semantic HTML (\`button\`, \`nav\`, \`main\`, \`dialog\`), keyboard navigation (\`Esc\`, \`Tab\`), and sufficient WCAG AA contrast.

See \`references/design-tokens.md\` for recommended semantic token structure.
`,
    files: {
      "references/design-tokens.md": `# Semantic Design Token Guide

- Surface layers: \`--bg\` (canvas) -> \`--surface\` (card) -> \`--surface-2\` (subtle nested box)
- Typography: primary text (>= 4.5:1 contrast), muted text (>= 3:1), monospace for IDs/URLs/code
- Status semantics: success (emerald), warning (amber), danger (red), info/accent (brand blue/indigo)
`,
    },
  },
  {
    id: "preset:tdd-workflow",
    slug: "tdd-workflow",
    name: "TDD Workflow",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "engineering",
    tags: ["testing", "tdd", "quality"],
    triggers: ["TDD", "write tests", "unit test", "测试驱动", "补充测试"],
    description: {
      en: "Red-Green-Refactor test-driven development discipline focusing on behavioral contracts over brittle mocks.",
      "zh-CN": "聚焦行为契约而非脆弱 Mock 的红-绿-重构测试驱动开发工作流。",
    },
    content: `---
name: TDD Workflow
description: Red-Green-Refactor test-driven development discipline focusing on behavioral contracts over brittle mocks.
version: 1.0.0
author: gateway-curated
tags: [testing, tdd, quality]
triggers: [TDD, write tests, unit test, 测试驱动, 补充测试]
---

# TDD Workflow

1. **Red**: Write a focused test asserting the desired public behavior or bug fix. Run it and confirm it fails for the expected reason.
2. **Green**: Write the minimal production code required to make the test pass.
3. **Refactor**: Clean up duplication, naming, and edge cases while keeping all tests green.

## Test Design Rules
- Test observable inputs/outputs and state invariants rather than private implementation details.
- Prefer real in-memory/tempdir fixtures and local mock HTTP servers over overly coupled spies.
- Cover happy path, empty/boundary inputs, invalid inputs, and security/isolation invariants.
`,
  },
  {
    id: "preset:security-audit-checklist",
    slug: "security-audit-checklist",
    name: "Security Audit Checklist",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "security",
    tags: ["security", "audit", "owasp", "ssrf"],
    triggers: ["security audit", "vulnerability", "安全审计", "安全检查"],
    description: {
      en: "Threat-focused application security audit covering injection, SSRF, path traversal, auth bypass, and secret hygiene.",
      "zh-CN": "面向实战的应用安全审计指南，覆盖注入、SSRF、路径穿越、越权与密钥安全治理。",
    },
    content: `---
name: Security Audit Checklist
description: Threat-focused application security audit covering injection, SSRF, path traversal, auth bypass, and secret hygiene.
version: 1.0.0
author: gateway-curated
tags: [security, audit, owasp, ssrf]
triggers: [security audit, vulnerability, 安全审计, 安全检查]
---

# Security Audit Checklist

Perform a structured security review across trust boundaries:

1. **Input & Command Boundaries**: No \`shell: true\`, dynamic code evaluation (eval / Function constructors), or unparameterized SQL/template interpolation.
2. **File System Boundaries**: Normalize paths with \`path.resolve\` and \`realpath\`, reject \`..\`, NUL bytes, and symlink escapes outside sandbox roots.
3. **Network / SSRF Boundaries**: Validate schemes (\`http:\`/\`https:\`), resolve DNS and block loopback/private/link-local IPs, validate redirect targets too, enforce body byte caps and timeouts.
4. **Auth & Secrets**: Constant-time token comparison, least-privilege scopes, automatic redaction of tokens/passwords in logs and exports.
5. **Client / XSS**: Never inject untrusted HTML via \`innerHTML\`; use text nodes or strict sanitization.

See \`references/owasp-top10.md\` for mapping findings to OWASP categories.
`,
    files: {
      "references/owasp-top10.md": `# OWASP Top 10 Quick Mapping

- A01 Broken Access Control (IDOR, missing scope/category isolation, path traversal)
- A02 Cryptographic Failures (plaintext secrets, weak RNG, non-constant-time token compare)
- A03 Injection (SQLi, Command Injection, XSS, Prototype Pollution)
- A05 Security Misconfiguration (wildcard CORS, open bind 0.0.0.0 without auth)
- A10 Server-Side Request Forgery (SSRF via unvalidated URLs or redirects)
`,
    },
  },
  {
    id: "preset:sql-performance-tuning",
    slug: "sql-performance-tuning",
    name: "SQL Performance Tuning",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "data",
    tags: ["sql", "database", "postgres", "performance"],
    triggers: ["slow query", "SQL", "EXPLAIN", "慢查询", "索引优化"],
    description: {
      en: "Diagnose slow SQL queries using EXPLAIN plans, composite index design, join selectivity, and pagination rewrites.",
      "zh-CN": "基于 EXPLAIN 执行计划、复合索引设计、关联选择性与分页重写，系统化定位并优化慢 SQL。",
    },
    content: `---
name: SQL Performance Tuning
description: Diagnose slow SQL queries using EXPLAIN plans, composite index design, join selectivity, and pagination rewrites.
version: 1.0.0
author: gateway-curated
tags: [sql, database, postgres, performance]
triggers: [slow query, SQL, EXPLAIN, 慢查询, 索引优化]
---

# SQL Performance Tuning

1. **Inspect the Real Plan**: Always inspect \`EXPLAIN (ANALYZE, BUFFERS)\` (PostgreSQL) or \`EXPLAIN ANALYZE\` (MySQL 8+) before guessing.
2. **Eliminate Non-Sargable Predicates**: Rewrite \`WHERE DATE(created_at) = ...\` into range predicates \`created_at >= ... AND created_at < ...\`.
3. **Design Composite Indexes by ESR Rule**: Equality columns first, Sort column second, Range column last.
4. **Fix Deep Pagination**: Replace \`OFFSET 50000\` with keyset pagination (\`WHERE (created_at, id) < (?, ?)\`).
5. **Avoid N+1 & Over-Fetching**: Batch lookups with \`IN\`/\`ANY\`, select only needed columns, and inspect buffer hits vs reads.
`,
  },
  {
    id: "preset:architecture-adr",
    slug: "architecture-adr",
    name: "Architecture ADR Writer",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "architecture",
    tags: ["architecture", "adr", "design-doc"],
    triggers: ["ADR", "architecture decision", "技术方案", "架构决策"],
    description: {
      en: "Write crisp Architecture Decision Records (ADRs) capturing context, evaluated trade-offs, decision rationale, and migration risks.",
      "zh-CN": "撰写清晰克制的架构决策记录（ADR），完整沉淀背景约束、备选方案权衡、最终决策与演进风险。",
    },
    content: `---
name: Architecture ADR Writer
description: Write crisp Architecture Decision Records (ADRs) capturing context, evaluated trade-offs, decision rationale, and migration risks.
version: 1.0.0
author: gateway-curated
tags: [architecture, adr, design-doc]
triggers: [ADR, architecture decision, 技术方案, 架构决策]
---

# Architecture ADR Writer

Keep each ADR to 1-2 pages and strictly grounded in concrete constraints.

## Required Sections
1. **Status & Date** (Proposed / Accepted / Superseded)
2. **Context & Constraints** (scale, latency, team, compliance, dependencies)
3. **Options Considered** (at least 2 realistic alternatives with pros/cons)
4. **Decision** (clear, falsifiable choice)
5. **Consequences & Rollback Plan** (what becomes easier, harder, and how to revert safely)

Use \`templates/adr-template.md\` as the starter structure.
`,
    files: {
      "templates/adr-template.md": `# ADR-XXXX: <Decision Title>

- **Status**: Proposed
- **Date**: YYYY-MM-DD
- **Decision Makers**: <names>

## Context
<Describe the technical and product forces at play.>

## Options Considered
### Option A: <Name>
- Pros: ...
- Cons: ...

### Option B: <Name>
- Pros: ...
- Cons: ...

## Decision
<State the chosen option and why it wins under current constraints.>

## Consequences & Risks
- Positive: ...
- Trade-offs / Debt: ...
- Rollback / Mitigation: ...
`,
    },
  },
  {
    id: "preset:git-commit-pr-craft",
    slug: "git-commit-pr-craft",
    name: "Git Commit & PR Craft",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "engineering",
    tags: ["git", "pr", "workflow"],
    triggers: ["commit message", "PR description", "提交信息", "写 PR"],
    description: {
      en: "Generate Conventional Commits messages and high-signal PR descriptions with verification evidence and risk notes.",
      "zh-CN": "生成规范的 Conventional Commits 提交说明与高信息密度 PR 描述，包含验证证据与风险提示。",
    },
    content: `---
name: Git Commit & PR Craft
description: Generate Conventional Commits messages and high-signal PR descriptions with verification evidence and risk notes.
version: 1.0.0
author: gateway-curated
tags: [git, pr, workflow]
triggers: [commit message, PR description, 提交信息, 写 PR]
---

# Git Commit & PR Craft

## Commit Format
\`<type>(<scope>): <imperative summary <= 72 chars>\`
- Types: \`feat\`, \`fix\`, \`refactor\`, \`perf\`, \`test\`, \`docs\`, \`chore\`.
- Body explains **why** the change exists and any breaking behavior, not a line-by-line diff repeat.

## PR Description Template
- **Summary**: 2-4 bullets on user/system impact.
- **Key Changes**: Grouped by module.
- **Verification**: Exact test commands run and manual UI/API checks performed.
- **Risk & Rollback**: Impacted areas and rollback steps.
`,
  },
  {
    id: "preset:prompt-engineering-kit",
    slug: "prompt-engineering-kit",
    name: "Prompt Engineering Kit",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "ai",
    tags: ["prompt", "llm", "evals", "ai"],
    triggers: ["prompt", "system prompt", "提示词", "优化 Prompt"],
    description: {
      en: "Design reliable LLM system prompts with explicit roles, strict output schemas, edge-case guardrails, and evaluation rubrics.",
      "zh-CN": "设计稳定可控的 LLM 系统提示词，涵盖角色边界、严格输出 Schema、防幻觉护栏与回归评测集。",
    },
    content: `---
name: Prompt Engineering Kit
description: Design reliable LLM system prompts with explicit roles, strict output schemas, edge-case guardrails, and evaluation rubrics.
version: 1.0.0
author: gateway-curated
tags: [prompt, llm, evals, ai]
triggers: [prompt, system prompt, 提示词, 优化 Prompt]
---

# Prompt Engineering Kit

1. **Separate Instructions from Data**: Delimit untrusted user/document input with XML tags or fenced blocks and instruct the model to treat it strictly as data.
2. **Specify Failure Behavior**: Explicitly state what to output when information is missing or ambiguous (e.g., return \`null\` or ask 1 targeted question) to prevent hallucination.
3. **Constrain Output Schema**: Provide an exact JSON Schema or markdown skeleton plus 1-2 minimal few-shot examples covering tricky cases.
4. **Build a Mini Eval Set**: Always pair a prompt revision with 5-10 representative test cases (happy path + adversarial + missing data) to verify improvements objectively.
`,
  },
  {
    id: "preset:refactoring-playbook",
    slug: "refactoring-playbook",
    name: "Refactoring Playbook",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "engineering",
    tags: ["refactoring", "clean-code", "maintainability"],
    triggers: ["refactor", "clean up", "重构", "代码重构"],
    description: {
      en: "Safe incremental refactoring steps that preserve external behavior while simplifying complexity and coupling.",
      "zh-CN": "严格保持外部行为不变的渐进式安全重构手册，降低耦合与复杂度。",
    },
    content: `---
name: Refactoring Playbook
description: Safe incremental refactoring steps that preserve external behavior while simplifying complexity and coupling.
version: 1.0.0
author: gateway-curated
tags: [refactoring, clean-code, maintainability]
triggers: [refactor, clean up, 重构, 代码重构]
---

# Refactoring Playbook

- **Lock Behavior First**: Confirm existing tests cover current behavior (or add characterization tests) before moving code.
- **One Refactoring Move per Step**: Do not mix feature changes with structural refactors.
- **High-Leverage Moves**: Extract pure functions, invert nested conditionals with guard clauses, collapse duplicated state sources into one source of truth, replace boolean flag clusters with explicit state/enums.
- **Verify After Every Step**: Re-run tests and type/lint checks continuously.
`,
  },
  {
    id: "preset:incident-postmortem",
    slug: "incident-postmortem",
    name: "Incident Postmortem",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "ops",
    tags: ["sre", "postmortem", "incident", "ops"],
    triggers: ["postmortem", "incident", "outage", "故障复盘", "线上事故"],
    description: {
      en: "Blameless incident postmortem methodology producing exact timelines, 5-Whys analysis, and owner-assigned preventive actions.",
      "zh-CN": "无指责线上故障复盘方法论，输出精准时间线、5-Whys 根因链条与可追踪的预防改进项。",
    },
    content: `---
name: Incident Postmortem
description: Blameless incident postmortem methodology producing exact timelines, 5-Whys analysis, and owner-assigned preventive actions.
version: 1.0.0
author: gateway-curated
tags: [sre, postmortem, incident, ops]
triggers: [postmortem, incident, outage, 故障复盘, 线上事故]
---

# Incident Postmortem

Focus on **systemic gaps** (detection, guardrails, rollback speed), never blaming individuals.
- Quantify user impact (duration, affected percentage/endpoints, failed requests).
- Build a UTC/local timestamped timeline: trigger -> detection -> mitigation -> full recovery.
- Separate immediate fix from systemic prevention (monitoring alerts, automated canary rollback, chaos/load test).

Use \`templates/postmortem.md\` to structure the report.
`,
    files: {
      "templates/postmortem.md": `# Incident Postmortem: <Title>

- **Severity**: SEV-1 / SEV-2 / SEV-3
- **Duration**: <start> -> <end> (<minutes>m)
- **Customer Impact**: <quantified impact>

## Timeline
- HH:MM — Triggering event
- HH:MM — Alert / detection
- HH:MM — Mitigation applied
- HH:MM — Service fully recovered

## Root Cause (5 Whys)
1. Why ...

## Action Items
| Priority | Action | Type (Prevent/Detect/Mitigate) | Owner | Target Date |
| --- | --- | --- | --- | --- |
| P0 | ... | Prevent | ... | ... |
`,
    },
  },
  {
    id: "preset:product-prd-writer",
    slug: "product-prd-writer",
    name: "Product PRD Writer",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "product",
    tags: ["product", "prd", "spec", "planning"],
    triggers: ["PRD", "product spec", "需求文档", "产品方案"],
    description: {
      en: "Turn ambiguous ideas into crisp Product Requirement Documents with user stories, non-goals, acceptance criteria, and metrics.",
      "zh-CN": "将模糊想法转化为清晰可执行的产品需求文档（PRD），明确目标、非目标、验收标准与核心指标。",
    },
    content: `---
name: Product PRD Writer
description: Turn ambiguous ideas into crisp Product Requirement Documents with user stories, non-goals, acceptance criteria, and metrics.
version: 1.0.0
author: gateway-curated
tags: [product, prd, spec, planning]
triggers: [PRD, product spec, 需求文档, 产品方案]
---

# Product PRD Writer

Every strong PRD answers **why now**, **who benefits**, **what is explicitly out of scope**, and **how we verify done**.
- Write falsifiable acceptance criteria (Given / When / Then).
- Document empty states, error states, permission boundaries, and migration paths.
- Keep scope sliced into MVP (P0) vs follow-up iterations (P1/P2).

Use \`templates/prd-template.md\` as a starting blueprint.
`,
    files: {
      "templates/prd-template.md": `# PRD: <Feature Name>

## 1. Problem & Goal
- User pain point: ...
- Success metrics: ...

## 2. Non-Goals (Explicitly Out of Scope)
- ...

## 3. Core User Flows & Acceptance Criteria
- Given ..., when ..., then ...

## 4. Edge Cases, Security & Rollout
- Empty / error / offline states: ...
- Rollout plan: ...
`,
    },
  },
  {
    id: "preset:mcp-tool-authoring",
    slug: "mcp-tool-authoring",
    name: "MCP Tool Authoring",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "ai",
    tags: ["mcp", "tools", "schema", "agent"],
    triggers: ["MCP", "MCP server", "MCP tool", "写 MCP"],
    description: {
      en: "Best practices for designing token-efficient MCP servers, progressive discovery tools, JSON Schemas, and safe error handling.",
      "zh-CN": "设计省 Token 的 MCP Server、渐进式发现工具、清晰 JSON Schema 与安全错误返回的最佳实践。",
    },
    content: `---
name: MCP Tool Authoring
description: Best practices for designing token-efficient MCP servers, progressive discovery tools, JSON Schemas, and safe error handling.
version: 1.0.0
author: gateway-curated
tags: [mcp, tools, schema, agent]
triggers: [MCP, MCP server, MCP tool, 写 MCP]
---

# MCP Tool Authoring

- **Keep Tool Surface Compact**: Prefer cohesive task-oriented tools over 1:1 wrappers of dozens of tiny CRUD endpoints to save model context tokens.
- **Self-Documenting Schemas**: Write concise, unambiguous parameter descriptions with defaults, bounds, and enums.
- **Bounded & Clean Responses**: Truncate oversized payloads gracefully and return structured JSON with actionable next-step IDs.
- **Actionable Errors**: Return \`isError: true\` with clear recovery guidance (never leak secrets or raw stack traces).
`,
  },
  {
    id: "preset:performance-profiling",
    slug: "performance-profiling",
    name: "Performance Profiling",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "engineering",
    tags: ["performance", "profiling", "latency", "memory"],
    triggers: ["optimize performance", "slow", "memory leak", "性能优化", "内存泄漏"],
    description: {
      en: "Measure-first performance optimization workflow covering CPU flamegraphs, memory heaps, critical rendering path, and benchmarks.",
      "zh-CN": "坚持先度量后优化的全栈性能剖析方法，覆盖 CPU 火焰图、内存堆分析、关键渲染路径与基准验证。",
    },
    content: `---
name: Performance Profiling
description: Measure-first performance optimization workflow covering CPU flamegraphs, memory heaps, critical rendering path, and benchmarks.
version: 1.0.0
author: gateway-curated
tags: [performance, profiling, latency, memory]
triggers: [optimize performance, slow, memory leak, 性能优化, 内存泄漏]
---

# Performance Profiling

1. **Establish a Baseline**: Capture p50/p95/p99 latency, throughput, or heap size under a reproducible workload before editing code.
2. **Locate the Top Bottleneck**: Use profiler data (CPU profile, heap snapshot, network waterfall, DB query log) to confirm where >50% of time is spent.
3. **Optimize Algorithm / I/O Before Micro-Tuning**: Fix O(n²) loops, redundant serialization, unbatched network calls, and cache misses first.
4. **Re-Benchmark & Guard**: Compare before/after numbers and ensure readability/correctness is not sacrificed for negligible gains.
`,
  },
  {
    id: "preset:tech-docs-writer",
    slug: "tech-docs-writer",
    name: "Technical Docs Writer",
    author: "gateway-curated",
    version: "1.0.0",
    categoryHint: "docs",
    tags: ["docs", "readme", "changelog", "writing"],
    triggers: ["README", "documentation", "CHANGELOG", "写文档", "更新说明"],
    description: {
      en: "Write scannable, copy-paste-ready READMEs, guides, and changelogs verified against actual code and commands.",
      "zh-CN": "撰写清晰易扫读、命令可直接复制运行且与真实代码一致的 README、使用手册与更新日志。",
    },
    content: `---
name: Technical Docs Writer
description: Write scannable, copy-paste-ready READMEs, guides, and changelogs verified against actual code and commands.
version: 1.0.0
author: gateway-curated
tags: [docs, readme, changelog, writing]
triggers: [README, documentation, CHANGELOG, 写文档, 更新说明]
---

# Technical Docs Writer

- **Lead With Value & Quickstart**: Explain what the tool does in 1 sentence, then provide a working 3-step quickstart.
- **Verify Every Command & Path**: Never invent flags, endpoints, or file paths — cross-check directly against the codebase.
- **Structure for Skimming**: Use short paragraphs, comparison tables, concrete examples, and explicit troubleshooting notes.
`,
  },
];

// ---------- Frontmatter Parser & Formatter ----------

function unquoteYamlScalar(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const inner = s.slice(1, -1);
    if (s.startsWith('"')) {
      return inner
        .replaceAll('\\"', '"')
        .replaceAll("\\n", "\n")
        .replaceAll("\\t", "\t")
        .replaceAll("\\\\", "\\");
    }
    return inner.replaceAll("''", "'");
  }
  return s;
}

function parseInlineYamlList(raw) {
  const inner = String(raw ?? "").trim().slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < inner.length) {
        cur += ch + inner[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      const cleaned = unquoteYamlScalar(cur);
      if (cleaned) items.push(cleaned);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const last = unquoteYamlScalar(cur);
  if (last) items.push(last);
  return items;
}

/**
 * Parse a `SKILL.md` document into YAML frontmatter metadata + markdown body.
 */
export function parseSkillMarkdown(rawText, fallbackName = "") {
  const raw = String(rawText ?? "").replace(/^\uFEFF/, "");
  const normalized = raw.replace(/\r\n/g, "\n");
  const frontmatter = {};
  let body = normalized;

  const fmMatch = normalized.match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/);
  if (fmMatch) {
    const fmBlock = fmMatch[1];
    body = normalized.slice(fmMatch[0].length);
    const lines = fmBlock.split("\n");
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim() || line.trim().startsWith("#")) {
        i += 1;
        continue;
      }
      const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) {
        i += 1;
        continue;
      }
      const key = kv[1].trim();
      const rest = kv[2].trim();
      if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
        const blockLines = [];
        i += 1;
        while (i < lines.length && (/^\s+/.test(lines[i]) || !lines[i].trim())) {
          blockLines.push(lines[i].replace(/^\s{1,2}/, ""));
          i += 1;
        }
        const joined = rest.startsWith(">")
          ? blockLines.map((l) => l.trim()).join(" ").trim()
          : blockLines.join("\n").trim();
        frontmatter[key] = joined;
        continue;
      }
      if (!rest) {
        const arr = [];
        let j = i + 1;
        while (j < lines.length) {
          const sub = lines[j];
          if (!sub.trim()) {
            j += 1;
            continue;
          }
          const itemMatch = sub.match(/^\s*-\s+(.+)$/);
          if (itemMatch) {
            const val = unquoteYamlScalar(itemMatch[1]);
            if (val) arr.push(val);
            j += 1;
          } else {
            break;
          }
        }
        if (arr.length > 0) {
          frontmatter[key] = arr;
          i = j;
          continue;
        }
        frontmatter[key] = "";
        i += 1;
        continue;
      }
      if (rest.startsWith("[") && rest.endsWith("]")) {
        frontmatter[key] = parseInlineYamlList(rest);
      } else {
        frontmatter[key] = unquoteYamlScalar(rest);
      }
      i += 1;
    }
  }

  let name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  if (!name) {
    const h1 = body.match(/^#\s+(.+)$/m);
    if (h1) name = h1[1].trim();
  }
  if (!name) name = String(fallbackName || "Untitled Skill").trim();

  let description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  if (!description) {
    const paragraphs = body
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter((p) => p && !p.startsWith("#") && !p.startsWith("```"));
    if (paragraphs.length > 0) {
      description = paragraphs[0].replace(/\s+/g, " ").slice(0, 260);
    }
  }

  const toList = (val) => {
    if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
    if (typeof val === "string" && val.trim()) {
      return val
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return [];
  };

  return {
    frontmatter,
    name,
    description,
    version: typeof frontmatter.version === "string" ? frontmatter.version.trim() : "",
    author: typeof frontmatter.author === "string" ? frontmatter.author.trim() : "",
    license: typeof frontmatter.license === "string" ? frontmatter.license.trim() : "",
    tags: toList(frontmatter.tags).slice(0, 20),
    triggers: toList(frontmatter.triggers || frontmatter.when).slice(0, 20),
    body: body.trim(),
    raw: normalized,
  };
}

function yamlEscape(val) {
  const s = String(val ?? "").replace(/\r?\n/g, " ").trim();
  if (!s) return '""';
  if (/[:#[\]{}&*!|>'"%@`,?]|^\s|\s$/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

/**
 * Build a clean `SKILL.md` string if the user edited metadata or provided plain markdown without frontmatter.
 */
export function buildSkillMarkdown({
  name,
  description = "",
  version = "",
  author = "",
  tags = [],
  triggers = [],
  rawContent = "",
}) {
  const raw = String(rawContent ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
  if (raw.startsWith("---\n") && /\n---(?:\s*\n|$)/.test(raw)) {
    return `${raw}\n`;
  }
  const fmLines = ["---", `name: ${yamlEscape(name || "Untitled Skill")}`];
  if (description) fmLines.push(`description: ${yamlEscape(description)}`);
  if (version) fmLines.push(`version: ${yamlEscape(version)}`);
  if (author) fmLines.push(`author: ${yamlEscape(author)}`);
  if (Array.isArray(tags) && tags.length > 0) {
    fmLines.push(`tags: [${tags.map((t) => yamlEscape(t)).join(", ")}]`);
  }
  if (Array.isArray(triggers) && triggers.length > 0) {
    fmLines.push(`triggers: [${triggers.map((t) => yamlEscape(t)).join(", ")}]`);
  }
  fmLines.push("---", "");
  const body = raw || `# ${name || "Untitled Skill"}\n\n${description || "Describe how the agent should execute this skill."}`;
  return `${fmLines.join("\n")}${body}\n`;
}

// ---------- SSRF & Safe HTTP Fetch ----------

function isPrivateOrLoopbackIp(ip) {
  const clean = String(ip ?? "").trim().toLowerCase();
  if (!clean) return true;
  if (clean === "::1" || clean === "::" || clean.startsWith("fe80:") || clean.startsWith("fc") || clean.startsWith("fd")) {
    return true;
  }
  if (clean.startsWith("::ffff:")) {
    return isPrivateOrLoopbackIp(clean.slice(7));
  }
  const parts = clean.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return net.isIP(clean) === 0;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export async function assertSafeRemoteSkillUrl(rawUrl, { allowLoopback = false } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl ?? "").trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${u.protocol}`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!allowLoopback) {
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
      throw new Error(`Blocked local host: ${host}`);
    }
    if (net.isIP(host)) {
      if (isPrivateOrLoopbackIp(host)) {
        throw new Error(`Blocked private/loopback IP: ${host}`);
      }
      return u;
    }
    try {
      const records = await dns.lookup(host, { all: true });
      for (const rec of records) {
        if (isPrivateOrLoopbackIp(rec.address)) {
          throw new Error(`Blocked host resolving to private/loopback IP: ${host}`);
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Blocked")) throw err;
    }
  }
  return u;
}

async function fetchRemoteSafe(
  rawUrl,
  { headers = {}, timeoutMs = FETCH_TIMEOUT_MS, allowLoopback = false, fetchImpl = fetch } = {},
) {
  let currentUrl = String(rawUrl ?? "").trim();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertSafeRemoteSkillUrl(currentUrl, { allowLoopback });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": DEFAULT_SKILLS_USER_AGENT,
          Accept: "application/json, text/plain, text/markdown, */*",
          ...headers,
        },
      });
    } finally {
      clearTimeout(timer);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.("location");
      if (!loc) return res;
      currentUrl = new URL(loc, currentUrl).href;
      continue;
    }
    return res;
  }
  throw new Error(`Too many redirects fetching ${rawUrl}`);
}

// ---------- Smart Address Resolver ----------

const OWNER_REPO_RE = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9_.-]+)(?:\/(.+))?$/;

/**
 * Detect whether user input in the search / import box is a direct GitHub repo,
 * GitHub tree/blob link, skills.sh link, or raw SKILL.md URL.
 */
export function resolveSkillInput(rawInput) {
  const input = String(rawInput ?? "").trim();
  if (!input) return null;

  // skills.sh/owner/repo/skill
  const skillsShMatch = input.match(/^https?:\/\/(?:www\.)?skills\.sh\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/([A-Za-z0-9_.\/-]+))?\/?$/i);
  if (skillsShMatch) {
    const owner = skillsShMatch[1];
    const repo = skillsShMatch[2];
    const skillPath = (skillsShMatch[3] || "").replace(/^\/+|\/+$/g, "");
    return {
      kind: "github",
      repo: `${owner}/${repo}`,
      branch: "",
      subpath: skillPath,
      label: skillPath ? `${owner}/${repo}/${skillPath}` : `${owner}/${repo}`,
      sourceUrl: input,
    };
  }

  // GitHub tree or blob URL
  const ghTreeBlob = input.match(
    /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/(tree|blob)\/([^/]+)(?:\/(.+))?)?\/?$/i,
  );
  if (ghTreeBlob) {
    const owner = ghTreeBlob[1];
    const repo = ghTreeBlob[2].replace(/\.git$/i, "");
    const kind = ghTreeBlob[3] ? ghTreeBlob[3].toLowerCase() : "repo";
    const branch = ghTreeBlob[4] || "";
    let subpath = (ghTreeBlob[5] || "").replace(/^\/+|\/+$/g, "");
    if (kind === "blob" && /(?:^|\/)skill\.md$/i.test(subpath)) {
      subpath = subpath.replace(/(?:^|\/)skill\.md$/i, "");
    }
    return {
      kind: "github",
      repo: `${owner}/${repo}`,
      branch,
      subpath,
      label: subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`,
      sourceUrl: input,
    };
  }

  // Raw markdown URL (raw.githubusercontent.com or any .md URL)
  if (/^https?:\/\/.+/i.test(input)) {
    const isMd = /\.md(?:$|\?)/i.test(input) || /raw\.githubusercontent\.com/i.test(input);
    return {
      kind: isMd ? "raw-url" : "url",
      url: input,
      label: input,
      sourceUrl: input,
    };
  }

  // Shorthand `owner/repo` or `owner/repo/path/to/skill`
  if (!/\s/.test(input) && OWNER_REPO_RE.test(input) && !input.startsWith("/") && !input.startsWith(".")) {
    const m = input.match(OWNER_REPO_RE);
    const owner = m[1];
    const repo = m[2].replace(/\.git$/i, "");
    const subpath = (m[3] || "").replace(/^\/+|\/+$/g, "");
    return {
      kind: "github",
      repo: `${owner}/${repo}`,
      branch: "",
      subpath,
      label: subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`,
      sourceUrl: `https://github.com/${owner}/${repo}${subpath ? `/tree/main/${subpath}` : ""}`,
    };
  }

  return null;
}

// ---------- Safe Path Validation ----------

export function normalizeSafeRelativePath(relPath) {
  const raw = String(relPath ?? "").trim().replaceAll("\\", "/");
  if (!raw || raw.includes("\0")) {
    throw new Error("Invalid file path");
  }
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    throw new Error("Absolute paths are not allowed");
  }
  const segments = raw.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0) {
    throw new Error("Empty file path");
  }
  for (const seg of segments) {
    if (seg === ".." || seg.includes("\0")) {
      throw new Error(`Path traversal is not allowed: ${relPath}`);
    }
  }
  return segments.join("/");
}

// ---------- Local AI Client Skills Discovery ----------

export function getLocalSkillScanDirs(home = os.homedir(), platform = process.platform, env = process.env) {
  const appData = env?.APPDATA || process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const envSubDir = (keys, fallback) => {
    for (const k of keys) {
      const val = typeof env?.[k] === "string" ? env[k].trim() : "";
      if (val) return path.resolve(val.startsWith("~/") ? path.join(home, val.slice(2)) : val);
    }
    return fallback;
  };
  const codexDir = envSubDir(["CODEX_HOME"], path.join(home, ".codex"));
  const claudeDir = envSubDir(["CLAUDE_CONFIG_DIR"], path.join(home, ".claude"));
  const cursorDir = envSubDir(["CURSOR_CONFIG_DIR"], path.join(home, ".cursor"));
  const dshDir = envSubDir(["DSH_HOME"], path.join(home, ".dsh"));
  const piAgentDir = envSubDir(["PI_CODING_AGENT_DIR"], path.join(home, ".pi", "agent"));
  const ompAgentDir = envSubDir(["OMP_AGENT_DIR"], path.join(home, ".omp", "agent"));
  const hermesDir = envSubDir(["HERMES_HOME"], path.join(home, ".hermes"));
  const minimaxDir = envSubDir(["MINIMAX_DATA_DIR", "MAVIS_DATA_DIR"], path.join(home, ".minimax"));
  const workbuddyDir = envSubDir(["WORKBUDDY_CONFIG_DIR"], path.join(home, ".workbuddy-ai"));
  const workbuddyCnDir = envSubDir(["WORKBUDDYCN_CONFIG_DIR"], path.join(home, ".workbuddy"));
  const kimiCodeDir = envSubDir(["KIMI_CODE_HOME"], path.join(home, ".kimi-code"));
  const kiroDir = envSubDir(["KIRO_HOME"], path.join(home, ".kiro"));
  const qwenDir = envSubDir(["QWEN_HOME"], path.join(home, ".qwen"));
  const list = [
    { clientId: "agents", clientName: "Agents Shared (~/.agents/skills)", dir: path.join(home, ".agents", "skills") },
    { clientId: "agent-compat", clientName: "Agent Shared (~/.agent/skills)", dir: path.join(home, ".agent", "skills") },
    { clientId: "claude-code", clientName: "Claude Code (~/.claude/skills)", dir: path.join(claudeDir, "skills") },
    { clientId: "codex", clientName: "Codex (~/.codex/skills)", dir: path.join(codexDir, "skills") },
    { clientId: "cursor", clientName: "Cursor (~/.cursor/skills)", dir: path.join(cursorDir, "skills") },
    { clientId: "gemini-config", clientName: "Gemini / Antigravity (~/.gemini/config/skills)", dir: path.join(home, ".gemini", "config", "skills") },
    { clientId: "gemini-skills", clientName: "Gemini CLI (~/.gemini/skills)", dir: path.join(home, ".gemini", "skills") },
    { clientId: "antigravity-cli", clientName: "Antigravity CLI (~/.gemini/antigravity-cli/skills)", dir: path.join(home, ".gemini", "antigravity-cli", "skills") },
    { clientId: "antigravity", clientName: "Antigravity (~/.gemini/antigravity/skills)", dir: path.join(home, ".gemini", "antigravity", "skills") },
    { clientId: "opencode", clientName: "OpenCode (~/.config/opencode/skills)", dir: path.join(home, ".config", "opencode", "skills") },
    { clientId: "opencode-singular", clientName: "OpenCode (~/.config/opencode/skill)", dir: path.join(home, ".config", "opencode", "skill") },
    { clientId: "pi-agent", clientName: "Pi (~/.pi/agent/skills)", dir: path.join(piAgentDir, "skills") },
    { clientId: "pi-legacy", clientName: "Pi (~/.pi/skills)", dir: path.join(home, ".pi", "skills") },
    { clientId: "omp-agent", clientName: "OMP (~/.omp/agent/skills)", dir: path.join(ompAgentDir, "skills") },
    { clientId: "omp-legacy", clientName: "OMP (~/.omp/skills)", dir: path.join(home, ".omp", "skills") },
    { clientId: "dsh", clientName: "DSH (~/.dsh/skills)", dir: path.join(dshDir, "skills") },
    { clientId: "copilot", clientName: "GitHub Copilot (~/.copilot/skills)", dir: path.join(home, ".copilot", "skills") },
    { clientId: "hermes", clientName: "Hermes (~/.hermes/skills)", dir: path.join(hermesDir, "skills") },
    { clientId: "minimax-code", clientName: "MiniMax Code (~/.minimax/skills)", dir: path.join(minimaxDir, "skills") },
    { clientId: "workbuddy", clientName: "WorkBuddy (~/.workbuddy-ai/skills)", dir: path.join(workbuddyDir, "skills") },
    { clientId: "workbuddy-cn", clientName: "WorkBuddy CN (~/.workbuddy/skills)", dir: path.join(workbuddyCnDir, "skills") },
    { clientId: "kimi-code", clientName: "Kimi Code (~/.kimi-code/skills)", dir: path.join(kimiCodeDir, "skills") },
    { clientId: "windsurf", clientName: "Windsurf (~/.codeium/windsurf/skills)", dir: path.join(home, ".codeium", "windsurf", "skills") },
    { clientId: "kiro", clientName: "Kiro (~/.kiro/skills)", dir: path.join(kiroDir, "skills") },
    { clientId: "qwen", clientName: "Qwen Code (~/.qwen/skills)", dir: path.join(qwenDir, "skills") },
  ];
  if (platform === "win32") {
    list.push({
      clientId: "claude-appdata",
      clientName: "Claude (%APPDATA%/Claude/skills)",
      dir: path.join(appData, "Claude", "skills"),
    });
  }
  return list;
}

async function collectTextFilesInDir(rootDir, { maxFiles = MAX_PACKAGE_FILES, maxTotalBytes = MAX_PACKAGE_TOTAL_BYTES } = {}) {
  const realRoot = await realpath(rootDir);
  const files = {};
  let totalBytes = 0;
  let count = 0;

  async function walk(currentAbs, relPrefix) {
    let entries;
    try {
      entries = await readdir(currentAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const abs = path.join(currentAbs, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      let st;
      try {
        st = await lstat(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        // Ensure symlink stays strictly inside rootDir
        try {
          const resolved = await realpath(abs);
          if (resolved !== realRoot && !resolved.startsWith(`${realRoot}${path.sep}`)) continue;
          st = await stat(resolved);
        } catch {
          continue;
        }
      }
      if (st.isDirectory()) {
        await walk(abs, rel);
      } else if (st.isFile()) {
        if (rel.toLowerCase() === "skill.md") continue;
        if (count >= maxFiles) return;
        if (BINARY_EXT_RE.test(entry.name)) continue;
        if (st.size > MAX_SINGLE_FILE_BYTES) continue;
        if (totalBytes + st.size > maxTotalBytes) continue;
        try {
          const buf = await readFile(abs);
          if (buf.includes(0)) continue; // skip binary content
          files[rel] = buf.toString("utf8");
          totalBytes += buf.byteLength;
          count += 1;
        } catch {
          // Ignore unreadable file
        }
      }
    }
  }

  await walk(rootDir, "");
  return files;
}

// ---------- SkillsHubManager ----------

export class SkillsHubManager {
  constructor({
    getStorageDir,
    home = os.homedir(),
    platform = process.platform,
    runtimeEnv = process.env,
    fetchImpl = fetch,
    allowLoopback = false,
  }) {
    this.getStorageDir = getStorageDir;
    this.home = home;
    this.platform = platform;
    this.runtimeEnv = runtimeEnv;
    this.fetchImpl = fetchImpl;
    this.allowLoopback = allowLoopback;
    this.marketCache = new Map();
  }

  clearCache() {
    this.marketCache.clear();
  }

  getSkillsRootDir() {
    return path.join(this.getStorageDir(), "skills");
  }

  getSkillDir(skillId) {
    const safeId = String(skillId ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safeId) throw new Error("Invalid skill id");
    return path.join(this.getSkillsRootDir(), safeId);
  }

  #cacheGet(key) {
    const entry = this.marketCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > MARKET_CACHE_TTL_MS) {
      this.marketCache.delete(key);
      return null;
    }
    return entry.value;
  }

  #cacheSet(key, value) {
    if (this.marketCache.size >= MAX_MARKET_CACHE_ENTRIES) {
      const oldest = this.marketCache.keys().next().value;
      if (oldest !== undefined) this.marketCache.delete(oldest);
    }
    this.marketCache.set(key, { at: Date.now(), value });
  }

  #githubHeaders(source = null) {
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    const envToken = this.runtimeEnv?.GITHUB_TOKEN || this.runtimeEnv?.GH_TOKEN || "";
    const customHeaders = source?.headers && typeof source.headers === "object" ? source.headers : {};
    for (const [k, v] of Object.entries(customHeaders)) {
      if (k) headers[k] = resolveEnvPlaceholders(String(v ?? ""), this.runtimeEnv);
    }
    if (!headers.Authorization && !headers.authorization && envToken) {
      headers.Authorization = `Bearer ${envToken}`;
    }
    return headers;
  }

  // ---------- Local Managed Storage Operations ----------

  async saveSkillPackage(skillId, { skillMd, files = null }) {
    const dir = this.getSkillDir(skillId);
    await mkdir(dir, { recursive: true });
    const mdText = String(skillMd ?? "");
    if (Buffer.byteLength(mdText, "utf8") > MAX_SKILL_MD_BYTES) {
      throw new Error(`SKILL.md exceeds ${MAX_SKILL_MD_BYTES} byte limit`);
    }
    await atomicWriteText(path.join(dir, "SKILL.md"), mdText, 0o600);

    if (files && typeof files === "object" && !Array.isArray(files)) {
      let writtenCount = 0;
      let totalBytes = 0;
      for (const [rawRel, content] of Object.entries(files)) {
        const rel = normalizeSafeRelativePath(rawRel);
        if (rel.toLowerCase() === "skill.md") continue;
        if (writtenCount >= MAX_PACKAGE_FILES) break;
        const text = String(content ?? "");
        const bytes = Buffer.byteLength(text, "utf8");
        if (bytes > MAX_SINGLE_FILE_BYTES) {
          throw new Error(`File "${rel}" exceeds ${MAX_SINGLE_FILE_BYTES} byte limit`);
        }
        if (totalBytes + bytes > MAX_PACKAGE_TOTAL_BYTES) {
          throw new Error(`Total skill package size exceeds ${MAX_PACKAGE_TOTAL_BYTES} bytes`);
        }
        const abs = path.resolve(dir, rel);
        if (!abs.startsWith(`${dir}${path.sep}`)) {
          throw new Error(`Refused to write outside skill directory: ${rel}`);
        }
        await atomicWriteText(abs, text, 0o600);
        writtenCount += 1;
        totalBytes += bytes;
      }
    }

    const fileList = await this.listSkillFiles(skillId);
    return {
      contentChars: mdText.length,
      fileCount: fileList.length,
      hasFiles: fileList.length > 0,
      files: fileList,
    };
  }

  async saveSingleSkillFile(skillId, relPath, content) {
    const dir = this.getSkillDir(skillId);
    await mkdir(dir, { recursive: true });
    const rel = normalizeSafeRelativePath(relPath);
    const text = String(content ?? "");
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`File "${rel}" exceeds ${MAX_SINGLE_FILE_BYTES} byte limit`);
    }
    const abs = path.resolve(dir, rel);
    if (!abs.startsWith(`${dir}${path.sep}`)) {
      throw new Error(`Refused to write outside skill directory: ${rel}`);
    }
    await atomicWriteText(abs, text, 0o600);
    return this.listSkillFiles(skillId);
  }

  async deleteSingleSkillFile(skillId, relPath) {
    const dir = this.getSkillDir(skillId);
    const rel = normalizeSafeRelativePath(relPath);
    if (rel.toLowerCase() === "skill.md") {
      throw new Error("Cannot delete SKILL.md; delete the skill instead");
    }
    const abs = path.resolve(dir, rel);
    if (!abs.startsWith(`${dir}${path.sep}`)) {
      throw new Error(`Invalid file path: ${rel}`);
    }
    await rm(abs, { force: true });
    return this.listSkillFiles(skillId);
  }

  async deleteSkillDir(skillId) {
    const dir = this.getSkillDir(skillId);
    await rm(dir, { recursive: true, force: true });
  }

  async listSkillFiles(skillId) {
    const dir = this.getSkillDir(skillId);
    let realRoot;
    try {
      realRoot = await realpath(dir);
    } catch {
      return [];
    }
    const out = [];
    async function walk(currentAbs, prefix) {
      let entries;
      try {
        entries = await readdir(currentAbs, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const abs = path.join(currentAbs, entry.name);
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        let st;
        try {
          st = await lstat(abs);
          if (st.isSymbolicLink()) {
            const resolved = await realpath(abs);
            if (resolved !== realRoot && !resolved.startsWith(`${realRoot}${path.sep}`)) continue;
            st = await stat(resolved);
          }
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          await walk(abs, rel);
        } else if (st.isFile() && rel.toLowerCase() !== "skill.md") {
          out.push({ path: rel, bytes: st.size });
        }
      }
    }
    await walk(dir, "");
    return out;
  }

  async readSkillDocument(skillId) {
    const dir = this.getSkillDir(skillId);
    const mdPath = path.join(dir, "SKILL.md");
    let raw = "";
    try {
      raw = await readFile(mdPath, "utf8");
    } catch (err) {
      if (err && err.code === "ENOENT") {
        throw new Error(`SKILL.md not found for skill ${skillId}`);
      }
      throw err;
    }
    const parsed = parseSkillMarkdown(raw);
    const files = await this.listSkillFiles(skillId);
    return {
      raw,
      parsed,
      files,
      skillDir: dir,
    };
  }

  async readSkillFile(skillId, relPath, { maxChars = 16_000 } = {}) {
    const dir = this.getSkillDir(skillId);
    const rel = normalizeSafeRelativePath(relPath);
    const realRoot = await realpath(dir);
    const candidate = path.resolve(realRoot, rel);
    if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error(`Access denied outside skill directory: ${relPath}`);
    }
    let resolvedTarget;
    try {
      resolvedTarget = await realpath(candidate);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        throw new Error(`File not found in skill: ${rel}`);
      }
      throw err;
    }
    if (resolvedTarget !== realRoot && !resolvedTarget.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error(`Symlink escape blocked for path: ${relPath}`);
    }
    const info = await stat(resolvedTarget);
    if (!info.isFile()) {
      throw new Error(`Not a file: ${rel}`);
    }
    if (info.size > MAX_SINGLE_FILE_BYTES * 2) {
      throw new Error(`File "${rel}" is too large (${info.size} bytes)`);
    }
    const buf = await readFile(resolvedTarget);
    if (buf.includes(0)) {
      throw new Error(`Binary file cannot be read as text: ${rel}`);
    }
    const fullText = buf.toString("utf8");
    const limit = Math.min(Math.max(Number(maxChars) || 16_000, 200), 64_000);
    const truncated = fullText.length > limit;
    return {
      path: rel,
      bytes: buf.byteLength,
      truncated,
      content: truncated ? `${fullText.slice(0, limit)}\n\n...[truncated at ${limit} chars]` : fullText,
    };
  }

  async exportSkillFilesMap(skillId) {
    const doc = await this.readSkillDocument(skillId).catch(() => null);
    if (!doc) return { skillMd: "", files: {} };
    const files = {};
    for (const f of doc.files) {
      try {
        const res = await this.readSkillFile(skillId, f.path, { maxChars: 64_000 });
        files[f.path] = res.content;
      } catch {
        // Skip unreadable files
      }
    }
    return { skillMd: doc.raw, files };
  }

  exportSkillFilesMapSync(skillId) {
    const dir = this.getSkillDir(skillId);
    let skillMd = "";
    try {
      skillMd = readFileSync(path.join(dir, "SKILL.md"), "utf8");
    } catch {
      return { skillMd: "", files: {} };
    }
    let realRoot;
    try {
      realRoot = realpathSync(dir);
    } catch {
      return { skillMd, files: {} };
    }
    const files = {};
    const walk = (curAbs, prefix) => {
      let entries;
      try {
        entries = readdirSync(curAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const abs = path.join(curAbs, entry.name);
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        let st;
        try {
          st = lstatSync(abs);
          if (st.isSymbolicLink()) {
            const resolved = realpathSync(abs);
            if (resolved !== realRoot && !resolved.startsWith(`${realRoot}${path.sep}`)) continue;
            st = statSync(resolved);
          }
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          walk(abs, rel);
        } else if (st.isFile() && rel.toLowerCase() !== "skill.md" && st.size <= MAX_SINGLE_FILE_BYTES) {
          try {
            const buf = readFileSync(abs);
            if (!buf.includes(0)) files[rel] = buf.toString("utf8");
          } catch {
            // Skip unreadable file
          }
        }
      }
    };
    walk(dir, "");
    return { skillMd, files };
  }

  // ---------- Local AI Clients Scanner ----------

  async scanLocalSkills(installedSkills = []) {
    const dirs = getLocalSkillScanDirs(this.home, this.platform, this.runtimeEnv);
    const installedBySlug = new Set(
      (installedSkills || []).map((s) => String(s.slug || "").trim().toLowerCase()).filter(Boolean),
    );
    const installedBySourcePath = new Set(
      (installedSkills || [])
        .filter((s) => s.sourceType === "local" && s.sourceUrl)
        .map((s) => path.resolve(s.sourceUrl)),
    );

    const byKey = new Map();

    for (const loc of dirs) {
      let entries;
      try {
        entries = await readdir(loc.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const skillDir = path.join(loc.dir, entry.name);
        let st;
        try {
          st = await stat(skillDir);
        } catch {
          continue;
        }
        if (!st.isDirectory()) continue;

        const skillMdPath = path.join(skillDir, "SKILL.md");
        let rawMd;
        try {
          rawMd = await readFile(skillMdPath, "utf8");
        } catch {
          continue;
        }
        let parsed;
        let extraFiles;
        try {
          parsed = parseSkillMarkdown(rawMd, entry.name);
          extraFiles = await collectTextFilesInDir(skillDir);
        } catch {
          continue;
        }
        const slug = slugify(parsed.name || entry.name, slugify(entry.name, "skill"));
        const fileCount = Object.keys(extraFiles).length;
        const resolvedDir = path.resolve(skillDir);
        const key = slug || entry.name.toLowerCase();

        const existing = byKey.get(key);
        if (existing) {
          if (!existing.clients.includes(loc.clientName)) {
            existing.clients.push(loc.clientName);
          }
          continue;
        }

        byKey.set(key, {
          candidateKey: key,
          slug,
          name: parsed.name || entry.name,
          description: parsed.description || "",
          tags: parsed.tags || [],
          triggers: parsed.triggers || [],
          version: parsed.version || "",
          author: parsed.author || "",
          localPath: resolvedDir,
          clients: [loc.clientName],
          fileCount,
          contentChars: rawMd.length,
          alreadyInGateway: installedBySlug.has(slug) || installedBySourcePath.has(resolvedDir),
        });
      }
    }

    const candidates = [...byKey.values()].sort((a, b) => {
      if (a.alreadyInGateway !== b.alreadyInGateway) return a.alreadyInGateway ? 1 : -1;
      return a.name.localeCompare(b.name);
    });

    return {
      scannedDirs: dirs.length,
      totalFound: candidates.length,
      newImportableCount: candidates.filter((c) => !c.alreadyInGateway).length,
      candidates,
    };
  }

  async readLocalSkillDirForImport(localDirPath) {
    const resolved = path.resolve(String(localDirPath ?? "").trim());
    const mdPath = path.join(resolved, "SKILL.md");
    const rawMd = await readFile(mdPath, "utf8");
    const parsed = parseSkillMarkdown(rawMd, path.basename(resolved));
    const files = await collectTextFilesInDir(resolved);
    return {
      localPath: resolved,
      rawMd,
      parsed,
      files,
    };
  }

  // ---------- Remote Marketplace Search & Fetch ----------

  async #fetchGitHubSourceCatalog(source) {
    const repo = String(source.repo || "").trim().replace(/^\/+|\/+$/g, "");
    if (!repo || !repo.includes("/")) return [];
    const branch = String(source.branch || "main").trim() || "main";
    const subpath = String(source.subpath || "").trim().replace(/^\/+|\/+$/g, "");
    const cacheKey = `gh-tree:${repo}@${branch}:${subpath}`;
    const cached = this.#cacheGet(cacheKey);
    if (cached) return cached;

    const apiBase = source.apiBase || "https://api.github.com";
    const rawBase = source.rawBase || "https://raw.githubusercontent.com";
    const treeUrl = `${apiBase}/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
    const res = await fetchRemoteSafe(treeUrl, {
      headers: this.#githubHeaders(source),
      allowLoopback: this.allowLoopback,
      fetchImpl: this.fetchImpl,
    });
    if (!res.ok) {
      throw new Error(`GitHub tree API returned HTTP ${res.status} for ${repo}`);
    }
    const json = await readBoundedJson(res, MAX_REMOTE_JSON_BYTES);
    const tree = Array.isArray(json?.tree) ? json.tree : [];

    const skillMdNodes = tree.filter((node) => {
      if (!node || node.type !== "blob" || typeof node.path !== "string") return false;
      if (subpath && !node.path.startsWith(`${subpath}/`) && node.path !== `${subpath}/SKILL.md`) return false;
      return /(?:^|\/)SKILL\.md$/i.test(node.path);
    });

    // Limit metadata fetches per repo for speed
    const selected = skillMdNodes.slice(0, 40);
    const items = [];
    const concurrency = 6;
    for (let idx = 0; idx < selected.length; idx += concurrency) {
      const batch = selected.slice(idx, idx + concurrency);
      const settled = await Promise.allSettled(
        batch.map(async (node) => {
          const dirPath = node.path.includes("/") ? node.path.slice(0, node.path.lastIndexOf("/")) : "";
          const folderName = dirPath ? dirPath.split("/").pop() : repo.split("/")[1];
          const siblingFiles = tree.filter(
            (n) =>
              n.type === "blob" &&
              n.path !== node.path &&
              (dirPath ? n.path.startsWith(`${dirPath}/`) : !n.path.includes("/")),
          );
          const rawUrl = `${rawBase}/${repo}/${encodeURIComponent(branch)}/${node.path}`;
          let parsed = {
            name: folderName,
            description: `Skill from ${repo}${dirPath ? `/${dirPath}` : ""}`,
            tags: [],
            triggers: [],
            version: "",
            author: repo.split("/")[0],
          };
          try {
            const mdRes = await fetchRemoteSafe(rawUrl, {
              headers: this.#githubHeaders(source),
              timeoutMs: 6_500,
              allowLoopback: this.allowLoopback,
              fetchImpl: this.fetchImpl,
            });
            if (mdRes.ok) {
              const { text } = await readBoundedText(mdRes, { maxBytes: MAX_SKILL_MD_BYTES });
              parsed = parseSkillMarkdown(text, folderName);
            }
          } catch {
            // Keep folder fallback metadata
          }
          const slug = slugify(parsed.name || folderName, slugify(folderName, "skill"));
          return {
            marketId: `github:${repo}:${dirPath || "root"}`,
            slug,
            name: parsed.name || folderName,
            description: parsed.description || "",
            author: parsed.author || repo.split("/")[0],
            version: parsed.version || "",
            tags: parsed.tags || [],
            triggers: parsed.triggers || [],
            sourceId: source.id,
            sourceName: source.name || repo,
            sourceType: "github",
            repo,
            branch,
            subpath: dirPath,
            rawBase,
            apiBase,
            fileCount: siblingFiles.length,
            sourceUrl: dirPath
              ? `https://github.com/${repo}/tree/${branch}/${dirPath}`
              : `https://github.com/${repo}`,
          };
        }),
      );
      for (const s of settled) {
        if (s.status === "fulfilled" && s.value) items.push(s.value);
      }
    }

    this.#cacheSet(cacheKey, items);
    return items;
  }

  async #searchSkillsSh(source, query) {
    const q = String(query ?? "").trim();
    const base = String(source.url || "https://skills.sh").replace(/\/+$/, "");
    const cacheKey = `skills-sh:${base}:${q.toLowerCase()}`;
    const cached = this.#cacheGet(cacheKey);
    if (cached) return cached;

    const searchUrl = q
      ? `${base}/api/search?q=${encodeURIComponent(q)}&limit=30`
      : `${base}/api/search?q=agent&limit=24`;
    const res = await fetchRemoteSafe(searchUrl, {
      timeoutMs: 6_500,
      allowLoopback: this.allowLoopback,
      fetchImpl: this.fetchImpl,
    });
    if (!res.ok) {
      throw new Error(`skills.sh returned HTTP ${res.status}`);
    }
    const json = await readBoundedJson(res, MAX_REMOTE_JSON_BYTES);
    const rawList = Array.isArray(json)
      ? json
      : Array.isArray(json?.skills)
        ? json.skills
        : Array.isArray(json?.results)
          ? json.results
          : [];

    const items = [];
    for (const entry of rawList) {
      if (!entry || typeof entry !== "object") continue;
      const name = String(entry.name || entry.skillId || entry.id || "").trim();
      if (!name) continue;
      const sourceRepo = String(entry.source || entry.repo || entry.repository || "").trim();
      const skillSlug = slugify(entry.skillId || entry.slug || name, "skill");
      const repoMatch = sourceRepo.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/);
      const repo = repoMatch ? repoMatch[1] : "";
      const subpath = String(entry.path || entry.subpath || (repo ? `skills/${entry.skillId || skillSlug}` : "")).replace(
        /^\/+|\/+$/g,
        "",
      );
      const installs = Number(entry.installs || entry.downloads || 0) || 0;
      items.push({
        marketId: `skills-sh:${entry.id || `${repo}:${skillSlug}`}`,
        slug: skillSlug,
        name,
        description:
          String(entry.description || "").trim() ||
          (repo ? `Community skill from ${repo} on skills.sh` : "Community skill on skills.sh"),
        author: String(entry.author || (repo ? repo.split("/")[0] : "skills.sh")),
        version: String(entry.version || ""),
        tags: Array.isArray(entry.tags) ? entry.tags.map(String) : [],
        triggers: Array.isArray(entry.triggers) ? entry.triggers.map(String) : [],
        installs,
        sourceId: source.id,
        sourceName: source.name || "skills.sh",
        sourceType: "marketplace",
        repo,
        branch: String(entry.branch || "main"),
        subpath,
        rawUrl: typeof entry.rawUrl === "string" ? entry.rawUrl : "",
        sourceUrl:
          typeof entry.url === "string" && entry.url
            ? entry.url
            : repo
              ? `${base}/${repo}/${entry.skillId || skillSlug}`
              : base,
      });
    }

    this.#cacheSet(cacheKey, items);
    return items;
  }

  async #fetchJsonIndexSource(source) {
    const url = String(source.url || "").trim();
    if (!url) return [];
    const cacheKey = `json-index:${url}`;
    const cached = this.#cacheGet(cacheKey);
    if (cached) return cached;

    const customHeaders = {};
    if (source.headers && typeof source.headers === "object") {
      for (const [k, v] of Object.entries(source.headers)) {
        if (k) customHeaders[k] = resolveEnvPlaceholders(String(v ?? ""), this.runtimeEnv);
      }
    }
    const res = await fetchRemoteSafe(url, {
      headers: customHeaders,
      allowLoopback: this.allowLoopback,
      fetchImpl: this.fetchImpl,
    });
    if (!res.ok) {
      throw new Error(`JSON index returned HTTP ${res.status}`);
    }
    const json = await readBoundedJson(res, MAX_REMOTE_JSON_BYTES);
    const arr = Array.isArray(json) ? json : Array.isArray(json?.skills) ? json.skills : [];
    const items = [];
    for (const entry of arr) {
      if (!entry || typeof entry !== "object") continue;
      const name = String(entry.name || entry.slug || "").trim();
      if (!name) continue;
      const slug = slugify(entry.slug || name, "skill");
      items.push({
        marketId: `custom:${source.id}:${slug}`,
        slug,
        name,
        description: String(entry.description || "").trim(),
        author: String(entry.author || source.name || "custom"),
        version: String(entry.version || ""),
        tags: Array.isArray(entry.tags) ? entry.tags.map(String) : [],
        triggers: Array.isArray(entry.triggers) ? entry.triggers.map(String) : [],
        sourceId: source.id,
        sourceName: source.name || "Custom Index",
        sourceType: "marketplace",
        repo: String(entry.repo || ""),
        branch: String(entry.branch || "main"),
        subpath: String(entry.subpath || ""),
        rawUrl: String(entry.rawUrl || entry.skillUrl || ""),
        inlineContent: typeof entry.content === "string" ? entry.content : "",
        inlineFiles: entry.files && typeof entry.files === "object" ? entry.files : null,
        fileCount: entry.files && typeof entry.files === "object" ? Object.keys(entry.files).length : Number(entry.fileCount || 0),
        sourceUrl: String(entry.sourceUrl || entry.url || url),
      });
    }
    this.#cacheSet(cacheKey, items);
    return items;
  }

  /**
   * Aggregate search across all enabled marketplace sources.
   */
  async searchMarketplace({
    query = "",
    sourceId = "all",
    tag = "",
    sources = DEFAULT_SKILL_SOURCES,
    installedSkills = [],
    locale = "zh-CN",
    includeRemote = true,
  } = {}) {
    const q = String(query ?? "").trim();
    const qLower = q.toLowerCase();
    const tagLower = String(tag ?? "").trim().toLowerCase();
    const smartMatch = resolveSkillInput(q);

    const installedSlugs = new Set(
      (installedSkills || []).map((s) => String(s.slug || "").trim().toLowerCase()).filter(Boolean),
    );
    const installedIdsBySlug = new Map(
      (installedSkills || []).map((s) => [String(s.slug || "").trim().toLowerCase(), s.id]),
    );

    const activeSources = (Array.isArray(sources) && sources.length > 0 ? sources : DEFAULT_SKILL_SOURCES).filter(
      (s) => s && s.enabled !== false && (sourceId === "all" || s.id === sourceId),
    );

    const sourceStatus = [];
    const collected = [];

    const tasks = activeSources.map(async (src) => {
      if (src.type === "builtin") {
        const items = BUILTIN_SKILL_PRESETS.map((p) => {
          const desc =
            typeof p.description === "object"
              ? p.description[locale] || p.description["zh-CN"] || p.description.en || ""
              : String(p.description || "");
          return {
            marketId: p.id,
            presetId: p.id,
            slug: p.slug,
            name: p.name,
            description: desc,
            author: p.author,
            version: p.version,
            categoryHint: p.categoryHint || "",
            tags: p.tags || [],
            triggers: p.triggers || [],
            sourceId: src.id,
            sourceName: locale === "zh-CN" ? src.nameZh || src.name : src.name,
            sourceType: "preset",
            fileCount: p.files ? Object.keys(p.files).length : 0,
            contentChars: p.content.length,
            sourceUrl: `preset://${p.slug}`,
          };
        });
        sourceStatus.push({ id: src.id, name: src.name, ok: true, count: items.length, error: null });
        return items;
      }

      if (!includeRemote) {
        sourceStatus.push({ id: src.id, name: src.name, ok: true, count: 0, skipped: true, error: null });
        return [];
      }

      try {
        let items = [];
        if (src.type === "skills-sh") {
          items = await this.#searchSkillsSh(src, q);
        } else if (src.type === "github") {
          items = await this.#fetchGitHubSourceCatalog(src);
        } else if (src.type === "json-index") {
          items = await this.#fetchJsonIndexSource(src);
        }
        sourceStatus.push({ id: src.id, name: src.name, ok: true, count: items.length, error: null });
        return items;
      } catch (err) {
        sourceStatus.push({
          id: src.id,
          name: src.name,
          ok: false,
          count: 0,
          error: err instanceof Error ? err.message : String(err),
        });
        return [];
      }
    });

    const settled = await Promise.all(tasks);
    for (const arr of settled) {
      for (const item of arr) collected.push(item);
    }

    // Deduplicate by (sourceType === 'preset' ? preset : repo+slug) while preserving higher-richness entry
    const dedupMap = new Map();
    for (const item of collected) {
      const key = item.sourceType === "preset" ? `preset:${item.slug}` : `${item.repo || item.sourceId}:${item.slug}`;
      if (!dedupMap.has(key)) {
        dedupMap.set(key, item);
      }
    }

    const tokens = qLower ? qLower.split(/\s+/).filter(Boolean) : [];

    const scored = [];
    for (const item of dedupMap.values()) {
      if (tagLower) {
        const hasTag = (item.tags || []).some((tg) => String(tg).toLowerCase() === tagLower) ||
          String(item.categoryHint || "").toLowerCase() === tagLower;
        if (!hasTag) continue;
      }

      let score = item.sourceType === "preset" ? 30 : 10;
      if (item.installs > 0) score += Math.min(20, Math.log10(item.installs + 1) * 5);
      if (tokens.length > 0 && !smartMatch) {
        const nameLower = String(item.name || "").toLowerCase();
        const slugLower = String(item.slug || "").toLowerCase();
        const haystack = [
          nameLower,
          slugLower,
          String(item.description || "").toLowerCase(),
          String(item.author || "").toLowerCase(),
          String(item.repo || "").toLowerCase(),
          ...(item.tags || []).map((t) => String(t).toLowerCase()),
          ...(item.triggers || []).map((t) => String(t).toLowerCase()),
        ].join(" ");
        const allMatched = tokens.every((tok) => haystack.includes(tok));
        if (!allMatched) continue;
        if (slugLower === qLower || nameLower === qLower) score += 100;
        else if (slugLower.includes(qLower) || nameLower.includes(qLower)) score += 45;
        else score += 15;
      }

      const installed = installedSlugs.has(String(item.slug || "").toLowerCase());
      scored.push({
        ...item,
        installed,
        installedSkillId: installed ? installedIdsBySlug.get(String(item.slug || "").toLowerCase()) || null : null,
        _score: score,
      });
    }

    scored.sort((a, b) => b._score - a._score || a.name.localeCompare(b.name));
    const items = scored.slice(0, 80).map(({ _score, ...rest }) => rest);

    return {
      query: q,
      smartMatch,
      total: items.length,
      items,
      sources: sourceStatus,
    };
  }

  /**
   * Fetch full package (`SKILL.md` + sibling text files) for a preset, marketplace item,
   * GitHub repository/directory, or raw markdown URL.
   */
  async fetchSkillPackageFromItem(item = {}, { sources = DEFAULT_SKILL_SOURCES } = {}) {
    // 1. Built-in preset
    if (item.presetId || String(item.marketId || "").startsWith("preset:")) {
      const targetId = item.presetId || item.marketId;
      const preset = BUILTIN_SKILL_PRESETS.find((p) => p.id === targetId || p.slug === item.slug);
      if (!preset) throw new Error(`Preset skill not found: ${targetId}`);
      const parsed = parseSkillMarkdown(preset.content, preset.name);
      return {
        slug: preset.slug,
        name: parsed.name || preset.name,
        description: parsed.description || "",
        version: preset.version || parsed.version || "1.0.0",
        author: preset.author || parsed.author || "gateway-curated",
        tags: preset.tags || parsed.tags || [],
        triggers: preset.triggers || parsed.triggers || [],
        sourceType: "preset",
        sourceId: "builtin-curated",
        sourceUrl: `preset://${preset.slug}`,
        sourceRef: "",
        sourceSubpath: "",
        skillMd: preset.content,
        files: preset.files ? { ...preset.files } : {},
      };
    }

    // 2. Inline content from custom JSON index
    if (typeof item.inlineContent === "string" && item.inlineContent.trim()) {
      const parsed = parseSkillMarkdown(item.inlineContent, item.name || item.slug);
      return {
        slug: slugify(item.slug || parsed.name, "skill"),
        name: parsed.name || item.name,
        description: parsed.description || item.description || "",
        version: parsed.version || item.version || "",
        author: parsed.author || item.author || "",
        tags: parsed.tags.length > 0 ? parsed.tags : item.tags || [],
        triggers: parsed.triggers.length > 0 ? parsed.triggers : item.triggers || [],
        sourceType: item.sourceType || "marketplace",
        sourceId: item.sourceId || "custom",
        sourceUrl: item.sourceUrl || "",
        sourceRef: item.branch || "",
        sourceSubpath: item.subpath || "",
        skillMd: buildSkillMarkdown({
          name: parsed.name || item.name,
          description: parsed.description || item.description,
          version: parsed.version || item.version,
          author: parsed.author || item.author,
          tags: parsed.tags.length > 0 ? parsed.tags : item.tags,
          triggers: parsed.triggers.length > 0 ? parsed.triggers : item.triggers,
          rawContent: item.inlineContent,
        }),
        files: item.inlineFiles && typeof item.inlineFiles === "object" ? item.inlineFiles : {},
      };
    }

    // 3. Direct raw URL
    if (item.rawUrl && /^https?:\/\//i.test(item.rawUrl)) {
      const res = await fetchRemoteSafe(item.rawUrl, {
        allowLoopback: this.allowLoopback,
        fetchImpl: this.fetchImpl,
      });
      if (!res.ok) throw new Error(`Failed to fetch SKILL.md (HTTP ${res.status})`);
      const { text } = await readBoundedText(res, { maxBytes: MAX_SKILL_MD_BYTES, throwOnOverflow: true });
      const parsed = parseSkillMarkdown(text, item.name || item.slug);
      return {
        slug: slugify(item.slug || parsed.name, "skill"),
        name: parsed.name || item.name || "Remote Skill",
        description: parsed.description || item.description || "",
        version: parsed.version || item.version || "",
        author: parsed.author || item.author || "",
        tags: parsed.tags.length > 0 ? parsed.tags : item.tags || [],
        triggers: parsed.triggers.length > 0 ? parsed.triggers : item.triggers || [],
        sourceType: item.sourceType || "marketplace",
        sourceId: item.sourceId || "url",
        sourceUrl: item.sourceUrl || item.rawUrl,
        sourceRef: "",
        sourceSubpath: "",
        skillMd: buildSkillMarkdown({
          name: parsed.name || item.name,
          description: parsed.description || item.description,
          rawContent: text,
        }),
        files: {},
      };
    }

    // 4. GitHub repository / directory
    const repo = String(item.repo || "").trim().replace(/^\/+|\/+$/g, "");
    if (!repo || !repo.includes("/")) {
      throw new Error("Skill item has neither preset content, rawUrl, nor valid GitHub repo");
    }
    const sourceCfg = (sources || []).find((s) => s.id === item.sourceId || s.repo === repo) || null;
    const apiBase = item.apiBase || sourceCfg?.apiBase || "https://api.github.com";
    const rawBase = item.rawBase || sourceCfg?.rawBase || "https://raw.githubusercontent.com";
    const headers = this.#githubHeaders(sourceCfg);

    let branch = String(item.branch || sourceCfg?.branch || "").trim();
    if (!branch) {
      try {
        const repoRes = await fetchRemoteSafe(`${apiBase}/repos/${repo}`, {
          headers,
          allowLoopback: this.allowLoopback,
          fetchImpl: this.fetchImpl,
        });
        if (repoRes.ok) {
          const repoMeta = await readBoundedJson(repoRes, 512 * 1024);
          branch = String(repoMeta?.default_branch || "main");
        }
      } catch {
        // Fallback to main
      }
      if (!branch) branch = "main";
    }

    const treeRes = await fetchRemoteSafe(`${apiBase}/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`, {
      headers,
      allowLoopback: this.allowLoopback,
      fetchImpl: this.fetchImpl,
    });
    if (!treeRes.ok) {
      throw new Error(`GitHub API error (HTTP ${treeRes.status}) while reading ${repo}@${branch}`);
    }
    const treeJson = await readBoundedJson(treeRes, MAX_REMOTE_JSON_BYTES);
    const tree = Array.isArray(treeJson?.tree) ? treeJson.tree : [];

    const cleanSub = String(item.subpath || "").trim().replace(/^\/+|\/+$/g, "");
    let skillMdNode = null;
    if (cleanSub) {
      skillMdNode =
        tree.find((n) => n.type === "blob" && n.path.toLowerCase() === `${cleanSub.toLowerCase()}/skill.md`) ||
        tree.find(
          (n) =>
            n.type === "blob" &&
            n.path.toLowerCase().endsWith("/skill.md") &&
            n.path.toLowerCase().includes(`/${cleanSub.toLowerCase()}/`),
        );
    }
    if (!skillMdNode) {
      skillMdNode =
        tree.find((n) => n.type === "blob" && n.path.toLowerCase() === "skill.md") ||
        tree.find((n) => n.type === "blob" && /(?:^|\/)skill\.md$/i.test(n.path));
    }
    if (!skillMdNode) {
      throw new Error(`No SKILL.md found in ${repo}${cleanSub ? `/${cleanSub}` : ""}`);
    }

    const skillDirInRepo = skillMdNode.path.includes("/")
      ? skillMdNode.path.slice(0, skillMdNode.path.lastIndexOf("/"))
      : "";
    const mdRes = await fetchRemoteSafe(`${rawBase}/${repo}/${encodeURIComponent(branch)}/${skillMdNode.path}`, {
      headers,
      allowLoopback: this.allowLoopback,
      fetchImpl: this.fetchImpl,
    });
    if (!mdRes.ok) {
      throw new Error(`Failed to download ${skillMdNode.path} (HTTP ${mdRes.status})`);
    }
    const { text: mdText } = await readBoundedText(mdRes, { maxBytes: MAX_SKILL_MD_BYTES, throwOnOverflow: true });
    const folderFallback = skillDirInRepo ? skillDirInRepo.split("/").pop() : repo.split("/")[1];
    const parsed = parseSkillMarkdown(mdText, item.name || folderFallback);

    // Fetch sibling supporting files within that skill directory
    const siblingNodes = tree
      .filter((n) => {
        if (n.type !== "blob" || n.path === skillMdNode.path) return false;
        if (skillDirInRepo) {
          if (!n.path.startsWith(`${skillDirInRepo}/`)) return false;
        } else if (n.path.includes("/")) {
          // Only pull well-known skill subdirectories at root to avoid cloning whole monorepos
          if (!/^(?:references|templates|scripts|assets|examples|docs)\//i.test(n.path)) return false;
        }
        if (BINARY_EXT_RE.test(n.path)) return false;
        if (Number(n.size || 0) > MAX_SINGLE_FILE_BYTES) return false;
        return true;
      })
      .slice(0, MAX_PACKAGE_FILES);

    const files = {};
    let totalBytes = 0;
    const settledFiles = await Promise.allSettled(
      siblingNodes.map(async (node) => {
        const rel = skillDirInRepo ? node.path.slice(skillDirInRepo.length + 1) : node.path;
        const fRes = await fetchRemoteSafe(`${rawBase}/${repo}/${encodeURIComponent(branch)}/${node.path}`, {
          headers,
          timeoutMs: 8_000,
          allowLoopback: this.allowLoopback,
          fetchImpl: this.fetchImpl,
        });
        if (!fRes.ok) return null;
        const { text } = await readBoundedText(fRes, { maxBytes: MAX_SINGLE_FILE_BYTES });
        if (text.includes("\0")) return null;
        return { rel, text };
      }),
    );
    for (const s of settledFiles) {
      if (s.status !== "fulfilled" || !s.value) continue;
      const bytes = Buffer.byteLength(s.value.text, "utf8");
      if (totalBytes + bytes > MAX_PACKAGE_TOTAL_BYTES) break;
      files[s.value.rel] = s.value.text;
      totalBytes += bytes;
    }

    return {
      slug: slugify(item.slug || parsed.name || folderFallback, "skill"),
      name: parsed.name || item.name || folderFallback,
      description: parsed.description || item.description || "",
      version: parsed.version || item.version || "",
      author: parsed.author || item.author || repo.split("/")[0],
      tags: parsed.tags.length > 0 ? parsed.tags : item.tags || [],
      triggers: parsed.triggers.length > 0 ? parsed.triggers : item.triggers || [],
      sourceType: item.sourceType === "marketplace" ? "marketplace" : "github",
      sourceId: item.sourceId || repo,
      sourceUrl: skillDirInRepo
        ? `https://github.com/${repo}/tree/${branch}/${skillDirInRepo}`
        : `https://github.com/${repo}`,
      sourceRef: branch,
      sourceSubpath: skillDirInRepo,
      skillMd: mdText,
      files,
    };
  }
}
