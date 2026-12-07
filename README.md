# DeerSuperGroup

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![GitHub](https://img.shields.io/badge/GitHub-DeerLuuu%2Fdeer--super--group-181717?logo=github)](https://github.com/DeerLuuu/deer-super-group)
[![Tests](https://img.shields.io/badge/tests-1293%20passed-brightgreen)](#开发与验证)

**一个本地优先的 AI 团队工作台**：Router 拆任务，成员在独立工作区里执行，邮箱与黑板共享上下文，人类负责决策与验收。

Electron + React + TypeScript，所有状态落在本地 SQLite；不配置 API Key 也能用 Mock 模型跑通「拆任务 → 运行 → 评审 → 交付」完整闭环。

![DeerSuperGroup 任务工作区](docs/ui-preview.png)

<sub>任务工作区：左侧任务列表，右侧概览 / 运行 / 评审 / Git / 历史；顶部是工作流阶段与「需要我处理」。</sub>

---

## 目录

- [核心能力](#核心能力)
- [界面怎么组织](#界面怎么组织)
- [快速开始](#快速开始)
- [第一次使用](#第一次使用)
- [模型配置](#模型配置)
- [权限、审批与满血模式](#权限审批与满血模式)
- [Git、PR 与合并队列](#gitpr-与合并队列)
- [记忆系统](#记忆系统)
- [看门狗与成本](#看门狗与成本)
- [后台任务控制台](#后台任务控制台)
- [数据与安全边界](#数据与安全边界)
- [代码结构](#代码结构)
- [开发与验证](#开发与验证)
- [分支并发开发流程](#分支并发开发流程)
- [已知限制](#已知限制)
- [文档](#文档)

---

## 核心能力

**团队与任务**
- 常驻 `Router` 负责理解目标、拆解 DAG；成员负责执行。Router 不直接改文件。
- 任务：手动新建，或由 Router 从对话/目标**预览**为计划草案（Plan Draft），可编辑、校验、确认后才落库。
- 执行内核：就绪队列、并发上限、依赖解锁、尝试次数、取消、重试、恢复与事件回放。
- 每一次运行都写入 append-only 事件日志，任务详情可回看 trace、Run 历史与失败原因。

**对话**
- Router / 成员各自独立的流式对话，支持停止生成、取消终态、失败重试。
- 统一轮次气泡：用户消息、助手回复、深度思考、工具调用与结果、失败/取消终态。
- 历史分页：消息与轮次两套游标独立加载，长对话可一直向前翻。
- `reasoning_content`（DeepSeek 思考）流式展示在可折叠的「深度思考」面板，并可机翻为中文。
- Markdown（GFM）渲染：标题、列表、代码块、表格、引用、链接；原始 HTML 一律丢弃防注入。

![Router 对话](docs/chat-preview.png)

<sub>Router 对话：流式回复、Markdown、上下文入口与「从这段对话规划」。</sub>

**工作台 UI**
- Dock 布局：对话 / 任务 / 团队 / 邮箱 / 记忆等主面板 + 运行 / 投票 / 看门狗 / 上下文 / 版本图 / 合并队列 / 计划草案 / 控制台等辅助面板，可拖动拆分、合并、调整分栏，按工作区与断点记忆。
- 任务星图：无限画布，拖动平移、滚轮缩放、一键适应，单击看概览、双击打开任务工作区。
- 任务工作区：概览 / 运行 / 评审 / Git / 历史 五个页签。
- 命令面板（Ctrl/⌘+K）：搜索任务、成员、邮件、记忆，或执行导航/新建/面板/Git 命令。
- 首次使用引导、错误恢复条、需要我处理清单、工作流阶段栏。

![团队驾驶舱与任务星图](docs/team-preview.png)

<sub>团队驾驶舱：交付进度、成员与任务星图（依赖边 + 状态颜色，可缩放/平移/按成员过滤）。</sub>

**协作与记忆**
- 邮箱：线程化收发，未读跟踪，成员与 Router 互通。
- 黑板：fact / decision / question / warning / artifact / link，支持置顶、复核、TTL、提升为决策、归档审批。
- 备忘录：成员私有的 lesson / failure / shortcut / preference，只有所属成员能检索。
- 团队投票：单选/多选、上限、`>N` / 多数 / 比例阈值、投票门槛、截止时间、改票与关闭审计。
- 记忆检索：FTS5 + LIKE 兜底，带置信度、新鲜度、置顶/复核加权与 token 预算。

![邮箱](docs/mailbox-preview.png)

<sub>邮箱：线程列表、未读标记、成员过滤与线程回复。</sub>

**质量门禁**
- 行级评审：diff 浏览、行级评论、blocker/建议、thread 解决/重开、评审人分配/替换、待评审决定版本化。
- 合并队列：入队、批准、检查、豁免、串行合并、恢复；required 模式下未通过评审不允许合并。

**可靠性**
- 看门狗：心跳、卡死、循环、无进展、成本预算、provider 429/quota 冷却与模型 fallback 链。
- 后台任务控制台：工作区内的命令会话、输出缓冲、stdin、停止与退出清理。
- 事件溯源 + 投影重建：任务/运行状态可从事件日志重放恢复。

---

## 界面怎么组织

主界面由四部分组成：

1. **左侧栏**：工作区切换、一级导航（对话 / 任务 / 团队 / 记忆 / 邮箱）、操作（搜索、新建、刷新、版本图、合并队列、面板、设置）。
2. **顶部工作流栏**：讨论 → 计划 → 运行 → 评审 → 交付 → 记忆，加「需要我处理」清单与预算/告警入口。
3. **中间 Dock**：可拖动重排的面板区，默认「对话 + 团队」双栏；窄窗口自动收敛为单栏。
4. **右侧/下方面板**：上下文可视化、运行面板、投票、看门狗等，按需打开。

常用快捷键：

| 快捷键 | 作用 |
|---|---|
| `Ctrl/⌘ + K` | 打开命令面板 |
| `Ctrl + B` | 折叠/展开侧栏 |
| `Alt + 1…6` | 快速切换一级页面 |
| `Ctrl + Alt + W` | 关闭当前面板（设置不可关闭） |
| `Ctrl + Shift + Alt + 方向键` | 移动 / 拆分当前面板 |
| `Ctrl + Shift + Alt + [ ]` | 调整当前分栏宽度 |
| `Ctrl + Enter` | 对话发送 |

弹窗打开时，Dock 与页面级快捷键会自动让位。

---

## 快速开始

要求：**Node.js 24+**、**pnpm**、Windows / macOS / Linux 桌面环境。

```bash
pnpm install
pnpm dev          # Vite(5173) + Electron 热更新
```

生产构建并启动：

```bash
pnpm build        # 生成 dist/ 与 dist-electron/
pnpm start
```

其他脚本：

| 命令 | 说明 |
|---|---|
| `pnpm typecheck` | TypeScript 全量类型检查 |
| `pnpm build` | 渲染层 + 主进程/preload 构建 |
| `pnpm test` | Vitest 全量测试 |
| `pnpm test:compiler` | React Compiler 相关子集测试 |
| `pnpm build:compiler` | 带 React Compiler 的构建（RC1-INFER 模式） |

### Electron 安装 / 启动问题

**下载失败（GitHub 访问受限）**：在项目根目录 `.npmrc` 固定镜像（已在仓库提交），或临时设置环境变量：

```powershell
# 已提交在 .npmrc：ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
pnpm rebuild electron
```

**报 `Electron failed to install correctly`**：`node_modules` 里的 electron 包缺二进制。可重装：

```powershell
pnpm rebuild electron
# 或指定官方安装器：
npx install-electron --no
```

**GPU 进程启动失败**（`GPU process isn't usable. Goodbye.`，常见于远程桌面 / 虚拟机 / 无显卡会话）：

```powershell
pnpm start -- --disable-gpu --no-sandbox
```


---

## 第一次使用

1. **打开工作区**：选择任意项目文件夹。应用会自动创建常驻 `Router` 并生成工作区概述（概述可关）。
2. **创建成员**：到「团队」点「+ 新建成员」（或首次使用卡片），填写名称、角色、模型、权限、系统提示词、人格与 `AGENTS.md`。

   ![成员编辑](docs/member-preview.png)
3. **规划任务**：在「对话」里描述目标，点「从这段对话规划」；或在任务页点「规划任务」。
   - Router 先给出**计划草案**（任务、负责人、依赖、优先级、验收标准）；
   - 草案里可编辑、校验（环依赖、负责人越界、数量上限等），确认后一次性创建任务 DAG。
4. **运行**：选中任务点「运行任务」。依赖未完成会被拒绝，并给出原因。
5. **看过程**：任务工作区里看「运行」（Run、trace、心跳）与「历史」。
6. **评审与交付**：「评审」页签看 diff、留行级评论与 blocker；通过后进入 Git / 合并队列。
7. **沉淀**：在「记忆」里发布黑板条目或写备忘录，下一轮任务会自动检索。

> 没有成员时无法运行任务——这是刻意设计：Router 只做路由。

---

## 模型配置

默认是 **Mock 模式**：完全离线、确定性执行，用于演示与测试。

接真实模型（OpenAI 兼容）：

1. 打开「设置 → 模型」；
2. 取消勾选「使用 Mock 模式」；
3. 填写供应商 Base URL（例如 `https://api.deepseek.com/v1`）；
4. 选择 API Key 来源：
   - **直接填写**：Key 保存在本地 SQLite（仅建议个人开发环境）；
   - **读取环境变量（推荐）**：只保存变量名，Key 不进入数据库；
5. 点「获取模型列表」（同时是一次连接测试），把需要的模型加入「已添加的模型」；
6. 选默认模型，保存。

![模型设置](docs/models-preview.png)

### 多供应商与单模型参数

- 每个供应商独立配置 Base URL、Base URL 环境变量、API Key、API Key 环境变量；
- 同一 model id 来自不同供应商时以 `providerId:modelId` 区分，互不覆盖；
- 每个模型可单独设置：是否读取图片、上下文窗口、最大输出 tokens、是否开启深度思考、默认思考强度（low / medium / high / max）；
- 成员创建/编辑时只能从已添加模型里选，不能手填。

运行时映射：

- `contextWindow` 用于上下文面板的占用估算；
- `maxOutputTokens` 映射为请求里的 `max_tokens`；
- 开启深度思考时：DeepSeek 供应商发送 `thinking: {"type": "enabled"}` 与 `reasoning_effort`，关闭时发送 `{"type": "disabled"}`；其他供应商只发送 `reasoning_effort`；
- provider 返回 429 / quota（含 GLM `code 1308`）时会被识别为限流，触发模型冷却与 fallback 链，而不是在同一模型上反复重试。

### 环境变量

- Base URL 自动尝试 `DEEPSEEK_BASE_URL`、`OPENAI_BASE_URL`、`OPENAI_API_BASE`；
- API Key 自动尝试 `DEEPSEEK_API_KEY`、`OPENAI_API_KEY`，也可指定变量名；
- **环境变量优先于本地填写的值**。

如果从资源管理器启动读不到终端里的变量，可放到 Electron userData 目录：

```text
%APPDATA%\deer-super-group\.env
```

```dotenv
DEEPSEEK_API_KEY=sk-...
DEEPSEEK_BASE_URL=https://api.deepseek.com/v1
```

应用启动时自动加载（不进入仓库、不写入 SQLite）；Windows 上点「重新检测环境变量」会直接读注册表，修改系统变量后通常无需重启应用。

### 连接排查

1. 设置页顶部看 Key 来源：`Mock 模式` / `未配置 Key（将回退 Mock）` / `环境变量 X` / `本地保存的 Key`；
2. 「获取模型列表」的错误码：
   - `HTTP 401/403`：Key 无效或无权限；
   - `HTTP 404`：Base URL 不对，或网关不支持 `/models`（仍可手填模型名）；
   - `ENOTFOUND / ECONNREFUSED / fetch failed`：网络、DNS 或代理问题；
3. 当前使用 Node `fetch`，**不会自动读取系统代理**；需要走代理需额外网络层配置。

---

## 权限、审批与满血模式

每个成员有独立权限档位（执行层硬门禁，模型无法绕过）：

| 权限 | 标签 | 含义 |
|---|---|---|
| `read_only` | 仅查看 | 可读文件/搜索/看任务黑板邮箱；拒绝一切写入与 shell |
| `workspace_write` | 工作区内修改 | 工作区内读写；shell 仅允许受限只读命令（`git status`、`ls`、`cat` 等，且禁止敏感文件、绝对路径、工作区外路径、组合语法） |
| `full_access` | 完全权限 | 全部工具（含任意 shell）；高风险动作仍写审计事件 |
| `auto_risk` | 自动风险投票 | 低风险自动放行并审计；中风险走规则评审投票；高风险弹窗请求**人类批准**（单次生效，120s 超时按未批准处理） |

审批链路：主进程在执行工具前发出请求 → 渲染层人工弹窗 → 回执一次性消费。

- 取消会话或取消 Run 时，未决审批会被立即终止，**迟到的“批准”不会执行工具**；
- 窗口重载/重开后，应用会从主进程补拉未决审批，不会静默超时。

**Full Throttle（满血模式）**：会话级提示与预算模式（更高的输出预算、思考强度与步数上限），**不改变任何权限**，也不自动批准任何工具。

---

## Git、PR 与合并队列

任务可以进入独立的 `git worktree` 分支执行，由 Git 服务管理生命周期：

- **worktree 隔离**：`deer/<task>-<slug>` 分支 + 独立工作目录；带租约防并发抢占，重启后可回收陈旧的 worktree。
- **提交守卫**：任务 finalize 与手动提交都检查敏感路径（`.env*`、私钥、`.ssh/` 等）、超大文件与疑似秘密内容；rename 的旧路径同样受检。
- **失败/取消策略**：可配置推送 WIP 提交、保留 worktree、导出 patch。
- **Git 面板**：真实 SourceTree 风格布局——历史 / 工作区 / diff / 操作区，可在 1440 默认宽度下拖动划分。
  - 支持暂存/取消暂存（含 rename 的旧路径）、按标题+正文提交、`.gitignore` 预览与应用；
  - 工作区 diff 支持行级浏览与 hunk 折叠；未跟踪文件、中文路径都能正确处理。
- **PR 与检查**：支持 GitHub / GHE / 本地模式，自动创建 PR、读取 checks、AI 生成 PR/合并草稿（需真实模型）。
- **评审门禁**：任务评审模式 `required / advisory / off`；required 时 blocker 未解决或未批准一律不允许合并。
- **合并队列**：入队 → 批准/豁免检查 → 串行合并 → 冲突自动开修复任务 → 可恢复；head 变化会让批准失效并回到等待检查/评审（取决于是否要求批准）。

![版本图与工作区](docs/git-preview.png)

<sub>版本图：提交历史、分支、工作区变更与 diff；支持暂存、提交、生成 .gitignore 与跳转评审。</sub>

---

## 记忆系统

- **黑板**（团队共享）：领域化条目，支持置顶、复核、TTL、提升为决策；TTL/陈旧条目会进入归档审批，由人类决定归档或恢复。
- **备忘录**（成员私有）：lesson / failure / shortcut / preference，**只有所属成员**能检索与写入。
- **任务摘要**：`task.complete` 写入结构化摘要（changes / files / tests / decisions / risks / openQuestions），任务完成与 Run 收尾不会互相覆盖。
- **检索**：FTS5 索引 + LIKE 兜底；带置信度、新鲜度、置顶/复核加权与 token 预算；Agent 通过 `memory.search` / `memory.context` / `memory.memo.write` / `memory.board.list` / `memory.board.post` 使用。

![记忆黑板](docs/memory-preview.png)

<sub>记忆：黑板按领域分组，支持事实/决策/问题/警告、置顶、复核、TTL 与归档审批。</sub>

---

## 看门狗与成本

- **信号**：心跳超时、重复动作、无进展、连续错误、token 突增、死锁（deadman）。
- **自动干预**：先提示（nudge），再暂停/交接（handoff），超过自动干预上限升级为人工处理；自动动作可整体关闭。
- **模型降级**：provider 429 / quota（含 GLM 5 小时限额 `code 1308`）触发冷却与 fallback 链；同一 provider 短窗口内连续失败会做 provider 级冷却。
- **预算**：任务/成员/工作区日预算，软阈值告警、硬阈值阻止启动。
- **成本**：按模型价格快照记账（含未完成 Run 的 provisional 记账），可在看门狗面板查看明细。

---

## 后台任务控制台

- 在工作区内启动命令会话（默认 shell），可多标签、查看输出、写 stdin、停止与清空；
- 路径限制在工作区内（realpath 校验，禁止 `..`/绝对路径逃逸），环境变量白名单，输出 2MB 环形缓冲；
- 提权命令（sudo / runas / gsudo / pkexec）直接拒绝；破坏性命令需要一次性确认；
- Windows 上停止会终止整棵进程树；应用退出时会清理所有会话。

---

## 数据与安全边界

- **数据目录**：`%APPDATA%\deer-super-group\`（macOS/Linux 为 Electron 默认 userData）：
  - `deer.db`（SQLite：工作区、成员、任务、运行、事件、记忆、评审、看门狗等）+ 迁移前的 `.v1-backup*`；
  - `window-state.json`（窗口位置/尺寸/最大化）；
  - `main-process.log`（主进程异常日志）；
  - 可选 `.env`（启动时加载的环境变量）。
- **IPC**：渲染层只能通过 `window.deer`（contextBridge）访问 130+ 个白名单通道；`contextIsolation` 开启、`nodeIntegration` 关闭。
- **导航**：外部链接只交给系统浏览器；主框架导航被限制在应用自身 origin。
- **API Key**：环境变量模式下不写入数据库；直接填写模式会以明文存在本地 SQLite。

---

## 代码结构

```
electron/
  main.ts              Electron 主进程：窗口、IPC、Git/模型/记忆/评审/控制台接线、退出清理
  preload.ts           contextBridge 暴露 window.deer（渲染层唯一 API）
  windowState.ts       窗口状态持久化与多显示器/DPI 校验
  processGuards.ts     主进程异常与断管保护
  console/             后台任务控制台（进程树管理、路径 jail、输出缓冲）
src/
  shared/              领域类型、IPC 契约、权限/满页文案、深链解析、记忆工具、投票等纯逻辑
  kernel/
    store.ts           SQLite 存储 + append-only 事件日志 + 投影
    model.ts           OpenAI 兼容流式客户端 + Mock 客户端 + provider 错误分类
    tools.ts           工具定义、路径 jail、权限门禁、审批
    permission.ts      权限档位与风险分级
    loop.ts            Agent Loop（模型 → 工具 → 结果 → 再模型）
    service.ts         编排层：工作区、成员、任务、运行、对话、规划、邮箱、黑板
    execution/         执行内核：状态机、调度、租约、事件、投影重建
    taskGraph*.ts      任务图与依赖
  memory/              记忆存储与检索（黑板/备忘录/摘要/FTS）
  review/              行级评审（diff、锚点重定位、评审人、门禁）
  watchdog/            看门狗、成本、fallback 与告警
  git/                 Git 服务（worktree、提交守卫、PR provider、合并队列）
  shell/               Dock 布局、面板边界、工作流/星图数据、控制台 UI
  canvas/              交互画布（布局、交互、导出）
  interactive/         提问表单（流程、弹窗、卡片）
  App.tsx              工作台主界面
  styles.css           暗色主题
scripts/               构建、分支 worktree、CDP 走查脚本
docs/                  design / 团队协作记录 / 预览图
```

**核心原则**：kernel 不依赖 UI；UI 只通过 `window.deer` 与主进程通信；所有运行写入事件日志，状态可重放。

---

## 开发与验证

提交 PR 前必须跑：

```bash
pnpm typecheck
pnpm build
pnpm test
```

- 测试用 Vitest，包含单元、集成与真实 Electron/CDP 走查脚本；`pnpm test` 会排除本地 `branches/` worktree，避免重复执行。
- 走查脚本：`scripts/t419-cdp.mjs`、`scripts/gitwrite-cdp.mjs`、`scripts/t576-layout-check.mjs`、`scripts/t600-parity-check.mjs`。

---

## 分支并发开发流程

项目使用 Git worktree 并行开发，最多 3 个 active 分支，统一放在 `branches/`（该目录被 gitignore）：

```bash
pnpm branch:start t68 execution-kernel   # 从最新 origin/main 建分支 + worktree
pnpm branch:sync t68-execution-kernel    # 开发前、提 PR 前同步主分支
pnpm branch:list
pnpm branch:finish t68-execution-kernel  # 检查已同步 main → push → gh pr create（不自动合并）
pnpm branch:remove t68-execution-kernel  # 合并后清理
```

规则：

- **一个功能 / 一个分支 / 一个 PR**，遵循最小功能原则；
- 不混入无关重构、格式化、依赖升级或顺手修复；
- `main` 只接受 PR 合并；PR 按 [`.github/pull_request_template.md`](.github/pull_request_template.md) 填写；
- 同时最多 3 个 worktree；`branch:finish` 拒绝尚未包含最新 `origin/main` 的分支。

详细流程见 [AGENTS.md](AGENTS.md) §8。

---

## 已知限制

- 仍是 P0 阶段，没有打包安装器与签名，目前以开发态/构建态运行。
- API Key 直接填写时以明文存在本地 SQLite。
- 模型请求**不会自动读取系统代理**。
- 插件 / MCP / Skills 分区入口已就绪，运行时尚未接入。
- 任务默认在工作区目录内执行；Git 隔离需要开启并按任务创建 worktree。
- Dock 自研 v2 渲染器仍是 opt-in（`localStorage["deer.dock.engine"]="v2"`），默认使用成熟的 dockview 渲染。

后续优先方向：打包与签名、插件/MCP/Skills 运行时、代理设置、更多 provider 原生适配（如 GLM 限额识别）。

---

## 文档

- [DESIGN.md](DESIGN.md)：架构与设计决策（含 §14 团队投票、§15 权限/满血模式）
- [AGENTS.md](AGENTS.md)：仓库协作与分支/PR 规程
- [docs/team/](docs/team/)：每轮任务的 design / review / verification 记录与截图
