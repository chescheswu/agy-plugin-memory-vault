<div align="center">

<img src="./assets/logo.svg" alt="Memory Vault Logo" width="76" height="76" />

# Memory Vault · AI 记忆保险库

**给你的 AI 助手装上一个持久化、可视化的「外接大脑」—— 100% 本地隐私、零依赖配置、完全由你掌控。**

[English](./README.md) | **简体中文**

[![Version](https://img.shields.io/badge/version-v3.0.0-6366f1?style=flat-square)](https://github.com/chescheswu/agy-plugin-memory-vault/releases/latest)
[![Engine](https://img.shields.io/badge/engine-%E7%BA%AF_Node.js_%C2%B7_%E9%9B%B6_Python-10b981?style=flat-square)](#环境要求)
[![Privacy](https://img.shields.io/badge/privacy-100%25_%E6%9C%AC%E5%9C%B0%E7%A6%BB%E7%BA%BF-0ea5e9?style=flat-square)](#隐私与安全)
[![Protocol](https://img.shields.io/badge/MCP_App-Google_Antigravity-f59e0b?style=flat-square)](#30-秒快速安装)
[![License](https://img.shields.io/badge/license-MIT-64748b?style=flat-square)](./LICENSE)

<br />

[30 秒快速安装](#30-秒快速安装) · [v3.0 核心升级](#-v30-全新升级) · [四大核心工作区](#-四大核心工作区) · [多 Agent 协同](#-让所有-ai-助手接入你的记忆库) · [MCP 工具一览](#mcp-工具一览)

</div>

---

## 为什么你需要 Memory Vault？

每次开启新的 AI 对话，都要像面对「失忆症患者」一样重新交代项目规范、个人偏好和踩过的坑？好不容易让 AI 记了笔记，结果它要么乱建文件，要么悄悄把你辛辛苦苦写的规则覆盖掉？

**Memory Vault** 把你本地一个普通的 Obsidian / Markdown 文件夹，升级为**跨 Agent 共享、有安全护栏、可实时可视化演进的 AI 记忆中枢**：

- **告别失忆** — 每次对话启动时（`SessionStart`），自动按 Token 预算把核心规则与上下文注入给 AI。
- **告别乱改规则** — AI 绝不能私自覆盖你的核心规则，只能提交 **Proposal 变更提案**，由你在界面里逐行对比 Diff 后一键批准或拒绝。
- **告别平台锁定** — 底层永远是你硬盘里的纯 `.md` 文件。Obsidian、VS Code、Memory Vault 都能直接打开编辑，不依赖任何云端服务器或私有数据库。

> ### ✨ v3.0 全新升级
> - **纯 Node.js 引擎（零 Python 依赖）** — 彻底移除 Python / Conda 环境依赖，只要有 Node.js 即可开箱即用。
> - **交互式记忆树（`Graph`）** — 像 Obsidian 一样酷炫的节点知识图谱，实时高亮记忆的 `+` 新增、`~` 修改、`−` 删除、`✦` 待审提案，支持 `#关键词` 关联与 Git 提交历史回放。
> - **全新 `Review` 审查工作台** — 将 AI **Proposals（规则提案）**、跨助手 **Journal（每日日志）** 与自动挖掘的 **Insights（高频洞察）** 合三为一。
> - **30 秒新手引导向导** — 在没有 Vault 的新电脑上首次打开，自动弹出 3 步向导，一键初始化目录模板或关联已有 Obsidian 仓库。
> - **内置 Agent 适配指南** — 自带 `rules/AGENTS.md` 与 `skills/memory-vault-adapter/SKILL.md`，并在设置页提供一键 **Copy Agent Guide**。
> - **极致极简 UI & 移动端适配** — 单行响应式顶栏、`⌘K` 全局命令面板、以及所有开关旁清晰克制的 `i` 悬浮说明提示。

---

## 🧠 四大核心工作区

Memory Vault 作为原生 MCP App 在 Antigravity 内全屏运行，包含 **4 个清晰专注的顶层标签页**：

### 1. `Vault` — 极简专注的 Markdown 编辑器
- **CodeMirror 6 双栏/源码编辑**，支持实时预览、`[[双向链接]]` 跳转、以及全局 `⌘K` 快速搜文件/建笔记/切页面。
- **草稿防丢恢复 + SHA-256 冲突保护**，多窗口或 Agent 并发写入时绝不误覆盖。
- **只读归档保护**（`99-Legacy/`）默认锁定，防止历史资料被误改。

### 2. `Graph` — 记忆树与知识图谱
- 基于高分屏 HTML5 Canvas 的交互式图谱，支持 **Tree（树形）/ Radial（放射）/ Graph（力导向）** 三种拓扑一键丝滑切换。
- **记忆增删改一目了然**：
  - 🟢 `+` **新增记忆** · 🟡 `~` **内容修改** · 🔴 `−` **已删除幽灵节点** · 🟣 `✦` **AI 待审提案**
- **时间轴回放（Time-Travel Replay）** — 拖动底部 Git 提交时间轴，直观回看记忆库是如何一步步生长演化的；点击任意节点即可在右侧查看 Diff 并跳转到正文。

### 3. `Review` — 提案审查、日志与自动洞察
- **Proposals（规则提案）** — 审查 AI 对 `00-Core/` 或 `00-Agents/` 提交的修改建议，逐行查看 Diff，一键批准落盘或驳回。
- **Journal（跨助手日志）** — 聚合查看不同 AI 助手（`agy`、`claude`、`cursor`、`codebuddy`）的每日工作流记录，支持随时 `+ Log` 快速补记。
- **Insights（自动洞察挖掘）** — 真正可运行的自动扫描器：按 `14d` / `30d` / `90d` 扫描 `01-Daily/`，自动提炼高频出现的 `project:<项目>`、`#标签` 以及「规则/踩坑/教训」信号，并附上可点击跳转的原始日志证据行。

### 4. `Settings` — 生命周期 Hook 与安全护栏
- **`SessionStart` 启动上下文路由** — 可视化管理开机注入的 L0 核心文件、Token 预算，以及按工作区路径动态触发的条件规则（带实时 Dry-Run 预览）。
- **`PreToolUse` 安全护栏** — 拦截危险的 `rm -rf` 命令与绕过 MCP 的直接文件写入，强制所有写入走带锁的安全通道，并记录完整审计日志。
- **Vault 切换 & Agent 指南** — 随时新建/切换 Vault，或一键复制 **Agent Adaptation Guide** 给其他 AI 工具使用。

```mermaid
flowchart LR
  A["AI 助手<br/>(Antigravity / Claude / Cursor / Codex)"] -->|1. 启动注入 L0 上下文| B["SessionStart Hook"]
  A -->|2. 安全读写与记日志| C["9 个 MCP 工具 + PreToolUse 护栏"]
  C -->|带文件锁原子写入| D[("本地 Markdown Vault<br/>00-Core · 00-Agents · 01-Daily")]
  C -->|核心规则变更提案| E["Review 审查工作台<br/>(逐行 Diff 批准 / 驳回)"]
  E -->|批准生效| D
  D <-->|实时同步与图谱渲染| F["Memory Vault 界面<br/>Vault · Graph · Review · Settings"]
```

---

## ⚡ 30 秒快速安装

### 环境要求
- **Google Antigravity**（支持 MCP Apps 与插件系统）
- **Node.js >= 20**（无需 Python，无需手动 `npm install`，仓库内 `dist/` 已预打包完毕！）

### 方式一：一行命令 `git clone`（推荐，后续升级只需 `git pull`）

```bash
git clone https://github.com/chescheswu/agy-plugin-memory-vault.git ~/.gemini/config/plugins/chester-workflow
```

> **后续更新插件：** `cd ~/.gemini/config/plugins/chester-workflow && git pull`

### 方式二：下载 Release 压缩包（无需安装 Git）

1. 前往 [**Latest Release**](https://github.com/chescheswu/agy-plugin-memory-vault/releases/latest) 下载 **`agy-plugin-memory-vault-v3.0.0.zip`**。
2. 解压到 `~/.gemini/config/plugins/chester-workflow`（确保 `plugin.json` 位于 `~/.gemini/config/plugins/chester-workflow/plugin.json`）。

### 首次使用（3 步向导自动引导）

1. 打开 **Google Antigravity**，在左侧边栏 **Plugins** 下点击 **Memory Vault**（或直接在对话里说：`"Open Memory Vault"`）。
2. 如果是新电脑且尚未配置过记忆库，界面会自动进入 **3 步引导向导**：
   - 选择 **新建 Vault**（默认如 `~/Documents/Memory Vault`，自动生成 `00-Core/`、`00-Agents/`、`01-Daily/`、`Welcome.md` 及可选 `git init`）**或** **关联已有 Obsidian / Markdown 文件夹**。
3. 马上试试这 3 句开箱指令：
   - `"Open Memory Vault"`
   - `"Log today's progress to Memory Vault"`
   - `"Search recent daily logs in Memory Vault"`

> **从 v2.x 升级？** 你原有的 `VAULT_ROOT` 环境变量和 `${PLUGIN_DATA}/vault_config.json` 会自动无缝继承，无需重新初始化。

---

## 🤖 让所有 AI 助手接入你的记忆库

- **Google Antigravity**：安装即生效！插件内置 [`rules/AGENTS.md`](./rules/AGENTS.md) 与 [`skills/memory-vault-adapter/SKILL.md`](./skills/memory-vault-adapter/SKILL.md)，会自动约束 Agent 遵循「先搜索再精读、定期写日志、核心规则走提案」的工作流。
- **Claude Code / Cursor / Codex / CodeBuddy**：打开 Memory Vault 的 **Settings → Copy Agent Guide**，一键复制标准化接入指南，粘贴到你的 `CLAUDE.md`、`.cursorrules` 或系统提示词中即可共用同一个记忆库。

---

## 📖 参考手册

<details>
<summary><strong>MCP 工具一览（共 9 个工具）</strong></summary>

| 工具名 | 调用方 | 功能说明 |
| :--- | :--- | :--- |
| `open_memory_vault` | 用户 / Agent | 打开 Memory Vault 全屏工作区（支持指定 `vault` / `graph` / `review` / `settings` 标签页）。 |
| `vault_status` | Agent | 查看当前激活的 Vault 路径、文件数量与健康状态。 |
| `vault_search` | Agent | 一阶段快速检索（跨日志/核心规则/归档区，返回精简摘要行，节省上下文 Token）。 |
| `vault_read` | Agent | 二阶段按标题精读（仅拉取指定 `# 标题` 段落，自动截断防爆窗）。 |
| `vault_log` | Agent | 向 `01-Daily/agy/YYYY-MM/YYYY-MM-DD.md` 追加结构化工作日志。 |
| `vault_propose` | Agent | 向 **Review** 队列提交 `00-Core/` 或 `00-Agents/` 的 `patch` / `append` / `replace` 修改提案。 |
| `vault_append` | Agent | 带 `.locks/` 文件锁原子追加内容到可写笔记。 |
| `vault_patch` | Agent | 带文件锁原子精确替换可写笔记中的片段。 |
| `vault_replace` | Agent | 带文件锁原子重写可写笔记全文（自动拦截 `99-Legacy/`）。 |

</details>

<details>
<summary><strong>标准 Vault 目录结构</strong></summary>

```text
<你的记忆库根目录>/
├── Welcome.md                          # 新手向导生成的欢迎页
├── 00-Core/
│   ├── agent.md                        # AI 行为规范与安全边界（启动自动注入）
│   ├── protocol.md                     # 记忆读写与提案协作协议
│   └── user.md                         # 你的个人偏好与工作流背景
├── 00-Agents/
│   └── agy/adapter.md                  # 各 AI 助手专属适配说明
├── 01-Daily/
│   └── <agent>/YYYY-MM/YYYY-MM-DD.md   # 按助手与日期归档的每日工作流日志
└── 99-Legacy/                          # 只读历史归档区（默认锁定防误改）
```

</details>

---

## 🔒 隐私与安全

- **100% 本地离线运行** — 无遥测、无外部网络请求、前端页面（`dist/app.html`）与后端服务（`dist/server.mjs`）全部本地打包。
- **原子文件锁** — 所有写入操作均通过 `.locks/` 锁文件与临时文件原子重命名完成，多 Agent 并发也不损坏笔记。
- **Fail-Safe 安全兜底** — 即使 `hooks_config.json` 损坏，安全护栏依然默认拦截 `rm -rf` 与未授权的直接覆盖。

---

## 🛠️ 本地开发与构建

```bash
git clone https://github.com/chescheswu/agy-plugin-memory-vault.git
cd agy-plugin-memory-vault
npm install
npm run build     # 打包 dist/app.html (< 2 MiB) 与 dist/server.mjs
npm run verify    # 运行纯 Node Hook 兜底测试与完整 MCP stdio 集成测试
```

---

## 📄 开源协议

[MIT](./LICENSE) © [chescheswu](https://github.com/chescheswu)
