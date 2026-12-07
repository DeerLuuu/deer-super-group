import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  Agent,
  AnswerChatQuestionInput,
  AnswerChatQuestionResult,
  BoardEntry,
  CancelChatQuestionInput,
  CancelChatQuestionResult,
  ChatArtifactRecord,
  ChatEvent,
  ChatMessage,
  ChatMessagePageOptions,
  ChatQuestionRecord,
  ChatTrajectoryEntry,
  ChatTurnHistoryOptions,
  ChatTurnHistoryPage,
  ChatTurnStage,
  ChatTurnTerminal,
  ChatTurnTerminalStatus,
  ClearChatContextResult,
  CompactChatContextResult,
  ContextSection,
  ContextSnapshot,
  CreateAgentInput,
  CreateTaskInput,
  DeleteAgentResult,
  DeleteTaskResult,
  EventRecord,
  LlmSettings,
  LlmSettingsInfo,
  MailboxMessage,
  ModelListResult,
  PermissionMode,
  PostBoardInput,
  RecommendMembersRequest,
  RecommendMembersResponse,
  RiskApprovalRequest,
  Run,
  SchedulerSnapshot,
  SendMessageInput,
  Snapshot,
  Task,
  TranslationSettings,
  UpdateAgentInput,
  Workspace,
} from "../shared/types.js";
import { chatAbortKey } from "../shared/chatAgent.js";
import { buildAgentSystemPrompt } from "./chatAgentPrompt.js";
import {
  QUESTION_LIMITS,
  INTERACTIVE_PROMPT_V1,
  compressInteractiveForModel,
  formatQuestionAnswer,
  parseChatContent,
  questionExpiresAt,
  validateQuestionAnswers,
  type InteractiveError,
} from "../shared/interactive.js";
import {
  createLlmClientForModel,
  fetchModelListForProvider,
  resolveApiKey,
  type LlmMessage,
} from "./model.js";
import { resolveModelProfile, resolveProvider } from "../shared/models.js";
import {
  buildMemberRecommendationUserPrompt,
  MEMBER_RECOMMENDATION_SYSTEM_PROMPT,
  parseCandidateResponse,
} from "../shared/memberRecommendation.js";
import { safeErrorSummary, sanitizeErrorText } from "../shared/errorRedaction.js";
import {
  GIT_AI_LIMITS,
  buildGitAiMessages,
  capLooseText,
  parseGitAiDraft,
  sanitizeGitAiText,
  type GitAiDraftRequest,
  type GitAiDraftResponse,
  type GitMergeNotifyRequest,
  type GitMergeNotifyResponse,
} from "../shared/gitAi.js";
import {
  buildPlanDraftPrompt,
  hasHighRiskTask,
  parsePlanDraft,
  planDraftFingerprint,
  planSourceIssues,
  PLAN_DRAFT_SYSTEM_PROMPT,
  validatePlanDraft,
  type ConfirmPlanRequest,
  type ConfirmPlanResult,
  type PlanDraft,
  type PlanSource,
  type PreviewPlanResult,
} from "../shared/planDraft.js";
import {
  createBuiltinTools,
  ToolRegistry,
  type RiskApprovalOutcome,
  type ToolContext,
  type ToolPolicy,
} from "./tools.js";
import { runAgentLoop } from "./loop.js";
import { BingTranslator, splitTranslationChunks } from "./translate.js";
import { Store } from "./store.js";
import { TaskGraphService } from "./taskGraphService.js";
import {
  buildChatTurns,
  CHAT_TURNS_EVENT_LIMIT,
  CHAT_TURNS_MESSAGE_LIMIT,
} from "./chatTurnProjection.js";
import { fullThrottleBudget, withFullThrottle } from "./permission.js";
import { RISK_APPROVAL_TIMEOUT_MS } from "../shared/approval.js";
import {
  ExecutionKernel,
  type RunExecutionContext,
  type RunExecutionResult,
} from "./execution/kernel.js";
import { GitService } from "../git/gitService.js";
import type { FinalizeRunInput } from "../git/types.js";
import { WatchdogService } from "../watchdog/service.js";
import type {
  CostSnapshot,
  FallbackChain,
  RunHandoff,
  SetBudgetInput,
  SetFallbackChainInput,
  WatchdogAlert,
  WatchdogHealth,
  WatchdogHoldReason,
  WatchdogResult,
  WatchdogSnapshot,
} from "../shared/watchdog.js";
import { MemoryRuntime } from "../shared/memoryRuntime.js";
import { createMemoryTools } from "../shared/memoryTools.js";
import type {
  CastPollRequest,
  ClosePollRequest,
  CreatePollRequest,
  Poll,
  PollStatus,
} from "../shared/poll.js";
import { PollError } from "../shared/poll.js";

const PERMISSION_MODES: PermissionMode[] = [
  "read_only",
  "workspace_write",
  "full_access",
  "auto_risk",
];

/**
 * t58 IF-05：审批超时统一用 shared/approval.ts 的 RISK_APPROVAL_TIMEOUT_MS
 * （主进程与 renderer 共用，renderer 据此自动收起过期弹窗）。
 */

type RiskApprovalResult = RiskApprovalOutcome;

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}

function thinkingStyleFor(
  provider: { name: string; baseUrl: string },
  modelId: string,
): "deepseek" | "openai" {
  const haystack = `${provider.name} ${provider.baseUrl} ${modelId}`.toLowerCase();
  return haystack.includes("deepseek") ? "deepseek" : "openai";
}

function buildRouterSystemPrompt(workspace: Workspace, agents: Agent[], tasks: Task[]): string {
  const base = [
    "You are Router, the coordinator of an AI team called DeerSuperGroup.",
    `Workspace: ${workspace.name} at ${workspace.path}`,
    workspace.overview ? `Workspace overview:\n${workspace.overview}` : "",
    `Team:\n${agents
      .map((agent) => `- ${agent.name} (${agent.role})${agent.isRouter ? " [Router]" : ""}`)
      .join("\n")}`,
    `Tasks:\n${tasks.map((task) => `- ${task.title} [${task.status}]`).join("\n") || "(none)"}`,
    "You are chatting with the user. Be concise, ask for missing information, and suggest next steps.",
    "Tool access is governed by your permission mode and workspace policy, not by role. Read/inspect before editing; request approval when policy requires it; never claim a tool is unavailable without trying it.",
    "If the user wants a task plan, tell them to use the Plan button or describe the goal in detail.",
    "When the user asks for member recommendations but did not use /team, tell them to use /team 推荐成员. Never claim you lack permission to create members; explain that the Team create dialog requires confirmation.",
    "Never create agents yourself; the Team Dashboard is the only creation entry and always requires user confirmation.",
    // t64：交互协议 v1 只注入 Router 对话（worker 循环不注入，见设计 §5.8）。
    INTERACTIVE_PROMPT_V1,
  ]
    .filter(Boolean)
    .join("\n");
  return base;
}

function buildWorkerSystemPrompt(agent: Agent, task: Task, workspace: Workspace): string {
  return [
    `You are ${agent.name} (${agent.role}) in DeerSuperGroup, an AI team.`,
    `Workspace: ${workspace.name} at ${workspace.path}`,
    `Task: ${task.title}`,
    `Description: ${task.description || "(none)"}`,
    `Acceptance: ${task.acceptance.length ? task.acceptance.join("; ") : "(none)"}`,
    "",
    "Rules:",
    "- Work only inside the workspace directory.",
    "- Inspect files before editing; keep changes minimal.",
    "- Use shell.run for tests/builds when useful.",
    "- When finished, call task.complete with a structured summary.",
    "- If blocked, use mailbox.send to report to Router.",
    "",
    agent.persona ? `Persona:\n${agent.persona}` : "",
    agent.agentsMd ? `AGENTS.md:\n${agent.agentsMd}` : "",
    workspace.overview ? `Workspace overview:\n${workspace.overview}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function limitPayload(payload: unknown): unknown {
  const raw = JSON.stringify(payload ?? {});
  if (raw.length <= 6000) return payload;
  return { truncated: true, preview: raw.slice(0, 6000) };
}

// t175：终态摘要只保留用户可读错误；禁止 stack/provider body/tool args。
const TERMINAL_MESSAGE_MAX = 500;
const TERMINAL_CODE_MAX = 64;
const TERMINAL_TOOL_MAX = 120;
const TERMINAL_PAYLOAD_MAX = 2_048;

function terminalText(value: unknown, max: number): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  // t204：terminal 写入与投影/UI 共用同一 shared sanitizer，避免各写一套。
  return sanitizeErrorText(raw, max);
}

function terminalCode(error: unknown, fallback = "UNKNOWN"): string {
  if (!error || typeof error !== "object") return fallback;
  const record = error as { code?: unknown; name?: unknown };
  const raw = record.code ?? record.name;
  if (raw === undefined || raw === null) return fallback;
  const normalized = String(raw)
    .toUpperCase()
    .replace(/[^A-Z0-9_.-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, TERMINAL_CODE_MAX);
  return normalized || fallback;
}

function terminalRetryable(error: unknown): boolean {
  return !(error && typeof error === "object" && (error as { retryable?: unknown }).retryable === false);
}

function terminalTool(
  tool: { callId: string; name: string; step: number | null } | null,
): ChatTurnTerminal["tool"] {
  if (!tool) return null;
  return {
    callId: terminalText(tool.callId, TERMINAL_TOOL_MAX),
    name: terminalText(tool.name, TERMINAL_TOOL_MAX),
    step: Number.isFinite(tool.step) ? Number(tool.step) : null,
  };
}

function makeTerminal(input: {
  status: ChatTurnTerminalStatus;
  stage: ChatTurnStage;
  error?: unknown;
  tool?: { callId: string; name: string; step: number | null } | null;
  at?: string;
}): ChatTurnTerminal {
  const cancelled = input.status === "cancelled";
  return {
    status: input.status,
    stage: input.stage,
    code: cancelled ? "ABORTED" : terminalCode(input.error),
    message: cancelled ? null : terminalText(
      input.error instanceof Error ? input.error.message : input.error ?? "",
      TERMINAL_MESSAGE_MAX,
    ) || null,
    at: input.at ?? new Date().toISOString(),
    retryable: cancelled ? true : terminalRetryable(input.error),
    tool: terminalTool(input.tool ?? null),
    source: "event",
  };
}

function terminalFromEvent(event: EventRecord): ChatTurnTerminal | null {
  if (event.type !== "chat.turn_cancelled" && event.type !== "chat.turn_error") return null;
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const status: ChatTurnTerminalStatus =
    event.type === "chat.turn_cancelled" ? "cancelled" : "error";
  const stageRaw = String(payload.stage ?? "unknown");
  const stage: ChatTurnStage = ["model", "tool", "approval", "persist", "unknown"].includes(
    stageRaw,
  )
    ? (stageRaw as ChatTurnStage)
    : "unknown";
  const toolCallId = payload.toolCallId == null ? "" : String(payload.toolCallId);
  const toolName = payload.toolName == null ? "" : String(payload.toolName);
  const step = Number(payload.step);
  return {
    status,
    stage,
    code:
      payload.code == null
        ? status === "cancelled"
          ? "ABORTED"
          : "UNKNOWN"
        : terminalText(payload.code, TERMINAL_CODE_MAX) || null,
    message:
      status === "error" ? terminalText(payload.message, TERMINAL_MESSAGE_MAX) || null : null,
    at: String(payload.at ?? event.occurredAt ?? event.createdAt),
    retryable: payload.retryable !== false,
    tool:
      toolCallId || toolName
        ? {
            callId: terminalText(toolCallId, TERMINAL_TOOL_MAX),
            name: terminalText(toolName, TERMINAL_TOOL_MAX),
            step: Number.isFinite(step) ? step : null,
          }
        : null,
    source: "event",
  };
}


function parsePlan(text: string): Array<{
  title: string;
  description: string;
  acceptance: string[];
  dependsOn: number[];
}> {
  const cleaned = text.replace(/```json/gi, "").replace(/```/g, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("plan is not JSON");
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as {
    tasks?: Array<{
      title?: unknown;
      description?: unknown;
      acceptance?: unknown;
      dependsOn?: unknown;
    }>;
  };
  if (!Array.isArray(parsed.tasks) || parsed.tasks.length === 0) {
    throw new Error("plan has no tasks");
  }
  return parsed.tasks.map((task, index) => ({
    title: String(task.title ?? `任务 ${index + 1}`),
    description: String(task.description ?? ""),
    acceptance: Array.isArray(task.acceptance)
      ? task.acceptance.map((item) => String(item))
      : [],
    dependsOn: Array.isArray(task.dependsOn)
      ? task.dependsOn
          .map((item) => Number(item))
          .filter((item) => Number.isInteger(item) && item >= 0 && item < parsed.tasks!.length)
      : [],
  }));
}

export class AppService {
  readonly store: Store;
  /** O1-2：task owner/dependency 的唯一公开写边界。 */
  readonly tasks: TaskGraphService;
  private readonly listeners = new Set<(event: EventRecord) => void>();
  private readonly chatListeners = new Set<(event: ChatEvent) => void>();
  private readonly chatAborts = new Map<string, AbortController>();
  /** t179：思考机翻（默认 Bing Web Translator，无需 key）。 */
  private readonly translator = new BingTranslator();
  /** t181：模型翻译缓存（Bing 自身缓存）。 */
  private readonly translationCache = new Map<string, string>();
  /** t68：执行内核（事件/状态机/调度/重试/恢复）。 */
  private readonly kernel: ExecutionKernel;
  /** t96：Git 并行开发（worktree/PR/合并队列）；与内核通过 service 包装协作。 */
  readonly git: GitService;
  /** t123：记忆工作台运行时（MemoryStore/Service 适配，不改核心 schema）。 */
  readonly memory: MemoryRuntime;
  /** t144：看门狗/成本（独立 watchdog 表，不侵入内核投影）。 */
  readonly watchdog: WatchdogService;
  /**
   * DESIGN §15.4：Full Throttle 会话级状态（key = `workspaceId:agentId`）。
   * 仅会话级：不持久化、不写回 Agent 默认值、不随应用启动恢复；Agent 无工具可自行开启。
   */
  private readonly fullThrottle = new Set<string>();
  /**
   * t58 IF-05：高风险人类审批的待决请求（内存态，requestId 单次生效）。
   * 刷新/重开会话不残留批准——渲染层丢失即超时 human_required，绝不静默放行。
   */
  private readonly pendingApprovals = new Map<
    string,
    {
      resolve: (result: RiskApprovalResult) => void;
      timer: NodeJS.Timeout;
      workspaceId: string;
      taskId: string;
      request: RiskApprovalRequest;
    }
  >();
  private readonly approvalListeners = new Set<(request: RiskApprovalRequest) => void>();

  constructor(dataDir: string) {
    this.store = new Store(path.join(dataDir, "deer.db"));
    this.tasks = new TaskGraphService(this.store);
    this.store.onEvent((event) => {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // ignore listener errors
        }
      }
    });
    this.git = new GitService({ dataDir, store: this.store });
    this.memory = new MemoryRuntime(this.store);
    this.kernel = new ExecutionKernel({
      store: this.store,
      dataDir,
      executor: (ctx) => this.executeRun(ctx),
      hooks: {
        // Budget must be checked before Git prepares a worktree; Git capacity
        // still defers the task without consuming an attempt.
        beforeStart: (info) => {
          if (!this.watchdog.beforeStart(info)) return false;
          return this.git.beforeStart(info);
        },
        onRunStarted: (info) => this.watchdog.onRunStarted(info),
        onRunActivity: (info) => this.watchdog.onRunActivity(info),
        onRunHeartbeat: (info) => this.watchdog.onRunHeartbeat(info),
        onRunFinished: (info) => this.watchdog.onRunFinished(info),
      },
    });
    this.watchdog = new WatchdogService({
      store: this.store,
      kernel: this.kernel,
      dataDir,
    });
  }

  onEvent(listener: (event: EventRecord) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onChatEvent(listener: (event: ChatEvent) => void): () => void {
    this.chatListeners.add(listener);
    return () => this.chatListeners.delete(listener);
  }

  private emitChat(event: ChatEvent): void {
    for (const listener of this.chatListeners) {
      try {
        listener(event);
      } catch {
        // ignore listener errors
      }
    }
  }

  close(): void {
    this.watchdog.close();
    this.git.close();
    this.kernel.dispose();
    this.store.close();
  }

  listWorkspaces(): Workspace[] {
    return this.store.listWorkspaces();
  }

  async openWorkspace(folderPath: string): Promise<Workspace> {
    const resolved = path.resolve(folderPath);
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) throw new Error(`not a directory: ${resolved}`);
    const workspace = this.store.createWorkspace(path.basename(resolved), resolved);
    this.ensureRouter(workspace.id);
    if (!workspace.overview) {
      await this.summarizeWorkspace(workspace.id);
    }
    return this.store.getWorkspace(workspace.id) ?? workspace;
  }

  ensureRouter(workspaceId: string): Agent {
    const existing = this.store.listAgents(workspaceId).find((agent) => agent.isRouter);
    if (existing) return existing;
    return this.store.createAgent(
      {
        workspaceId,
        name: "Router",
        role: "coordinator",
        systemPrompt: [
          "You are Router, the coordinator of an AI team called DeerSuperGroup.",
          "You understand the user's goal, inspect the workspace, propose a task DAG, and dispatch work.",
          "You do not edit files or run commands yourself; workers do that.",
          "Prefer small, independently verifiable tasks with explicit acceptance criteria.",
        ].join("\n"),
        persona: "",
        agentsMd: "",
        model: null,
      },
      true,
    );
  }

  /**
   * t368/G2：用选中成员的模型 + systemPrompt，基于脱敏 diff/PR 摘要生成 PR/合并草稿。
   * 不修改 Git 状态、不绕过 review/merge gate；写入审计事件。
   */
  async generateGitAiDraft(input: GitAiDraftRequest): Promise<GitAiDraftResponse> {
    const workspace = this.store.getWorkspace(input.workspaceId);
    if (!workspace) {
      return { ok: false, code: "GIT_AI_WORKSPACE_MISSING", message: "工作区不存在", retryable: false };
    }
    const agent = this.store.getAgent(input.agentId);
    if (!agent || agent.workspaceId !== input.workspaceId) {
      return { ok: false, code: "GIT_AI_AGENT_MISSING", message: "成员不存在", retryable: false };
    }
    const task = input.taskId ? this.store.getTask(input.taskId) : null;
    if (input.taskId && (!task || task.workspaceId !== input.workspaceId)) {
      return { ok: false, code: "GIT_AI_TASK_MISSING", message: "任务不存在", retryable: false };
    }
    const settings = this.store.getLlmSettings();
    if (settings.mock) {
      return {
        ok: false,
        code: "GIT_AI_MOCK_DISABLED",
        message: "Mock 模式不调用模型，请切换真实模型后重试",
        retryable: false,
      };
    }
    if (settings.models.length === 0) {
      return {
        ok: false,
        code: "GIT_AI_NO_MODEL",
        message: "尚未配置模型；请先在设置中添加模型",
        retryable: false,
      };
    }
    const profile = resolveModelProfile(settings, agent.model ?? settings.model);
    if (!profile || !settings.models.some((model) => model.id === profile.id)) {
      return {
        ok: false,
        code: "GIT_AI_MODEL_NOT_CONFIGURED",
        message: "所选成员/默认模型未配置",
        retryable: false,
      };
    }

    const vcs = task ? this.git.getTaskVcs(task.id).vcs : null;
    const headSha = input.headSha ?? vcs?.headSha ?? null;
    let diffSummary = "未提供 diff 摘要";
    if (headSha) {
      const diff = await this.git.readDiff(input.workspaceId, {
        scope: "commit",
        sha: headSha,
        context: 2,
        maxBytes: 160_000,
      });
      if (diff.ok && diff.value) {
        const page = diff.value;
        const lines: string[] = [
          `files=${page.files.length} bytes=${page.bytes}${page.truncated ? " truncated" : ""}`,
        ];
        for (const file of page.files.slice(0, 80)) {
          let added = 0;
          let removed = 0;
          for (const hunk of file.hunks) {
            for (const line of hunk.lines) {
              if (line.kind === "+") added += 1;
              if (line.kind === "-") removed += 1;
            }
          }
          const firstLines = file.hunks
            .flatMap((hunk) => hunk.lines)
            .slice(0, 24)
            .map((line) => `${line.kind}${line.text}`)
            .join("\n");
          lines.push(
            `${file.status} ${file.path} (+${added}/-${removed})${file.truncated ? " [truncated]" : ""}\n${firstLines}`,
          );
        }
        diffSummary = capLooseText(lines.join("\n\n"), GIT_AI_LIMITS.diffSummary);
      } else {
        diffSummary = `diff unavailable: ${sanitizeGitAiText(diff.message ?? diff.errorCode, 500)}`;
      }
    }
    const prSummary = vcs?.pr
      ? `provider=${vcs.pr.provider} number=${vcs.pr.number ?? "manual"} state=${vcs.pr.state} url=${vcs.pr.url ?? "—"}`
      : "PR 尚未创建";
    const mergeSummary = vcs
      ? `branch=${vcs.branch ?? "—"} base=${vcs.baseBranch ?? "—"} head=${vcs.headSha ?? "—"} merge=${vcs.merge.state} commit=${vcs.merge.commitSha ?? "—"}`
      : `head=${headSha ?? "—"}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    try {
      const client = createLlmClientForModel(settings, profile);
      const completion = await client.complete({
        model: profile.modelId,
        messages: buildGitAiMessages({
          kind: input.kind,
          agentName: agent.name,
          agentRole: agent.role,
          agentSystemPrompt: agent.systemPrompt,
          workspaceName: workspace.name,
          taskTitle: task?.title ?? "（无任务）",
          taskDescription: task?.description ?? "",
          branch: vcs?.branch ?? null,
          baseBranch: vcs?.baseBranch ?? null,
          headSha,
          prSummary,
          mergeSummary,
          diffSummary,
        }),
        temperature: 0.2,
        maxOutputTokens: 1_800,
        signal: controller.signal,
      });
      const draft = parseGitAiDraft(completion.text);
      if (!draft) {
        return {
          ok: false,
          code: "GIT_AI_INVALID_DRAFT",
          message: "模型返回的草稿格式无效，请重试",
          retryable: true,
        };
      }
      this.git.recordAiDraft({
        kind: input.kind,
        workspaceId: input.workspaceId,
        taskId: task?.id,
        agentId: agent.id,
        model: profile.label || profile.modelId,
        title: draft.title,
      });
      return {
        ok: true,
        draft,
        agentName: agent.name,
        modelLabel: profile.label || profile.modelId,
        generatedAt: new Date().toISOString(),
      };
    } catch (error) {
      const message = sanitizeErrorText(
        error instanceof Error ? error.message : String(error),
        500,
      );
      if (controller.signal.aborted) {
        return { ok: false, code: "GIT_AI_TIMEOUT", message: "生成超时，请重试", retryable: true };
      }
      if (/\b429\b|rate.?limit|quota|1308|额度|限额/i.test(message)) {
        return { ok: false, code: "GIT_AI_RATE_LIMITED", message, retryable: true };
      }
      if (/\b401\b|unauthorized|invalid api.?key|authentication|认证|鉴权/i.test(message)) {
        return { ok: false, code: "GIT_AI_AUTH_FAILED", message, retryable: false };
      }
      return { ok: false, code: "GIT_AI_FAILED", message, retryable: true };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * t368：合并成功后向指定成员发线程邮箱。失败返回可重试错误，不改变 Git 合并结果。
   */
  notifyMerge(input: GitMergeNotifyRequest): GitMergeNotifyResponse {
    const workspace = this.store.getWorkspace(input.workspaceId);
    if (!workspace) {
      return { ok: false, code: "GIT_MERGE_NOTIFY_WORKSPACE_MISSING", message: "工作区不存在", retryable: false };
    }
    const task = this.store.getTask(input.taskId);
    if (!task || task.workspaceId !== input.workspaceId) {
      return { ok: false, code: "GIT_MERGE_NOTIFY_TASK_MISSING", message: "任务不存在", retryable: false };
    }
    const agent = this.store.getAgent(input.agentId);
    if (!agent || agent.workspaceId !== input.workspaceId) {
      return { ok: false, code: "GIT_MERGE_NOTIFY_AGENT_MISSING", message: "收件成员不存在", retryable: false };
    }
    const vcs = this.git.getTaskVcs(task.id).vcs;
    const summary = [
      `任务：${sanitizeGitAiText(task.title, 160)}`,
      `分支：${sanitizeGitAiText(vcs?.branch ?? input.branch ?? "—", 160)}`,
      `PR：${vcs?.pr?.number ? `#${vcs.pr.number}` : input.prNumber ? `#${input.prNumber}` : "manual"}`,
      `提交：${sanitizeGitAiText(vcs?.merge.commitSha ?? input.mergeCommitSha ?? "—", 80)}`,
      `文件：${vcs?.scopePaths?.length ?? 0}${vcs?.scopePaths?.length ? ` · ${vcs.scopePaths.slice(0, 16).map((p) => sanitizeGitAiText(p, 120)).join(", ")}` : ""}`,
    ].join("\n");
    const body = sanitizeGitAiText(input.body?.trim() || summary, 4_000);
    try {
      const existing = this.store
        .listMessages(input.workspaceId)
        .filter((message) => message.refs.includes(task.id))
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        .at(-1);
      const message = this.store.addMessage({
        workspaceId: input.workspaceId,
        from: "git",
        to: [agent.name],
        kind: "report",
        subject: `合并完成：${task.title.slice(0, 80)}`,
        body,
        refs: [task.id, ...(vcs?.pr?.url ? [vcs.pr.url] : [])],
        threadId: existing?.threadId ?? `merge:${task.id}`,
        parentId: existing?.id,
      });
      this.git.recordMergeNotified({
        workspaceId: input.workspaceId,
        taskId: task.id,
        agentId: agent.id,
        messageId: message.id,
        threadId: message.threadId,
      });
      return {
        ok: true,
        messageId: message.id,
        threadId: message.threadId,
        agentName: agent.name,
        subject: message.subject,
        body: message.body,
      };
    } catch (error) {
      return {
        ok: false,
        code: "GIT_MERGE_NOTIFY_FAILED",
        message: sanitizeErrorText(error instanceof Error ? error.message : String(error), 500),
        retryable: true,
      };
    }
  }

  async recommendMembers(input: RecommendMembersRequest): Promise<RecommendMembersResponse> {
    const workspace = this.store.getWorkspace(input.workspaceId);
    if (!workspace) {
      return { ok: false, code: "RECOMMEND_FAILED", message: "工作区不存在" };
    }
    if (input.mode !== "team-gap" && input.mode !== "description") {
      return { ok: false, code: "RECOMMEND_INVALID_SCHEMA", message: "推荐模式无效" };
    }
    const description = input.description?.trim() ?? "";
    if (input.mode === "description" && (!description || description.length > 2000)) {
      return {
        ok: false,
        code: "RECOMMEND_INVALID_SCHEMA",
        message: "成员描述需为 1–2000 字符",
      };
    }
    const settings = this.store.getLlmSettings();
    if (settings.mock) {
      return {
        ok: false,
        code: "MOCK_UNSUPPORTED",
        message: "Mock 模式不提供真实推荐，请手填或切换模型",
      };
    }
    if (settings.models.length === 0) {
      return {
        ok: false,
        code: "NO_MODEL_CONFIGURED",
        message: "尚未配置模型；请先在设置中添加模型",
      };
    }
    const agents = this.store.listAgents(input.workspaceId);
    const router = agents.find((agent) => agent.isRouter);
    const profile = resolveModelProfile(settings, router?.model ?? settings.model);
    if (!profile || !settings.models.some((model) => model.id === profile.id)) {
      return {
        ok: false,
        code: "MODEL_NOT_CONFIGURED",
        message: "当前模型未配置；请先在设置中配置模型",
      };
    }
    const tasks = this.store.listTasks(input.workspaceId);
    const history = router
      ? this.store.listChatMessages(input.workspaceId, router.id, 8)
      : [];
    const allowedModels = settings.models.map((model) => ({
      id: model.id,
      label: model.label,
    }));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const client = createLlmClientForModel(settings, profile);
      const completion = await client.complete({
        model: profile.modelId,
        messages: [
          { role: "system", content: MEMBER_RECOMMENDATION_SYSTEM_PROMPT },
          {
            role: "user",
            content: buildMemberRecommendationUserPrompt({
              mode: input.mode,
              description: input.mode === "description" ? description : undefined,
              workspaceName: workspace.name,
              workspacePath: workspace.path,
              overview: workspace.overview ?? undefined,
              members: agents.map((agent) => ({
                name: agent.name,
                role: agent.role,
                modelLabel:
                  settings.models.find((model) => model.id === agent.model)?.label ?? null,
              })),
              tasks: tasks.map((task) => ({
                title: task.title,
                description: task.description,
                status: task.status,
                ownerName: agents.find((agent) => agent.id === task.ownerId)?.name ?? null,
              })),
              recentContext: history
                .filter((message) => message.role !== "system")
                .map((message) => ({ role: message.role, content: message.content })),
              allowedModels,
            }),
          },
        ],
        temperature: 0.2,
        maxOutputTokens: 1600,
        signal: controller.signal,
      });
      const parsed = parseCandidateResponse(completion.text, settings.models);
      if (!parsed.ok) {
        return {
          ok: false,
          code: "RECOMMEND_INVALID_SCHEMA",
          message: `候选未通过安全校验：${parsed.issue}`,
        };
      }
      if (parsed.candidates.length === 0) {
        return {
          ok: false,
          code: "RECOMMEND_EMPTY",
          message: "Router 没有给出候选",
        };
      }
      const existingNames = new Set(agents.map((agent) => agent.name.toLowerCase()));
      const existingRoles = new Set(agents.map((agent) => agent.role.toLowerCase()));
      return {
        ok: true,
        result: {
          candidates: parsed.candidates.map((candidate) => ({
            ...candidate,
            candidateId: randomUUID(),
            nameConflict: existingNames.has(candidate.name.toLowerCase()),
            roleConflict: existingRoles.has(candidate.role.toLowerCase()),
          })),
          generatedAt: new Date().toISOString(),
          modelLabel: profile.label,
          context: {
            memberCount: agents.filter((agent) => !agent.isRouter).length,
            taskCount: tasks.length,
            hasDescription: Boolean(description),
          },
        },
      };
    } catch (error) {
      if (controller.signal.aborted) {
        return {
          ok: false,
          code: "RECOMMEND_TIMEOUT",
          message: "Router 推荐超时，请重试或自己设定成员",
        };
      }
      const message = sanitizeErrorText(
        error instanceof Error ? error.message : String(error),
        300,
      );
      if (/\b429\b|rate.?limit|quota|too many requests|1308|额度|限额/i.test(message)) {
        return { ok: false, code: "RECOMMEND_RATE_LIMITED", message };
      }
      if (/\b401\b|unauthorized|invalid api.?key|authentication|认证|鉴权/i.test(message)) {
        return { ok: false, code: "RECOMMEND_AUTH_FAILED", message };
      }
      return { ok: false, code: "RECOMMEND_FAILED", message };
    } finally {
      clearTimeout(timer);
    }
  }

  createAgent(input: CreateAgentInput): Agent {
    const existing = this.store
      .listAgents(input.workspaceId)
      .find((agent) => agent.name.toLowerCase() === input.name.trim().toLowerCase());
    if (existing) throw new Error(`member already exists: ${input.name}`);
    if (!input.name.trim()) throw new Error("member name is required");
    const settings = this.store.getLlmSettings();
    if (settings.models.length === 0) {
      throw new Error("model is not configured; configure a model before hiring a member");
    }
    let model = input.model;
    if (model) {
      const profile =
        settings.models.find((item) => item.id === model) ??
        settings.models.find((item) => item.modelId === model);
      if (!profile) {
        throw new Error(`model is not in the configured model list: ${model}`);
      }
      model = profile.id;
    }
    return this.store.createAgent({
      ...input,
      model,
      name: input.name.trim(),
      role: input.role.trim() || "engineer",
    });
  }

  updateAgent(input: UpdateAgentInput): Agent {
    const agent = this.store.getAgent(input.id);
    if (!agent) throw new Error(`member not found: ${input.id}`);

    // DESIGN §15：权限变更校验 + agent.permission_changed 事件。
    if (input.permission !== undefined) {
      if (!PERMISSION_MODES.includes(input.permission)) {
        throw new Error(`unknown permission mode: ${input.permission}`);
      }
    }

    const patch: Partial<
      Pick<
        Agent,
        "name" | "role" | "systemPrompt" | "persona" | "agentsMd" | "model" | "permission"
      >
    > = {};

    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name) throw new Error("member name is required");
      const duplicate = this.store
        .listAgents(agent.workspaceId)
        .find(
          (item) =>
            item.id !== agent.id && item.name.toLowerCase() === name.toLowerCase(),
        );
      if (duplicate) throw new Error(`member already exists: ${name}`);
      patch.name = name;
    }
    if (input.role !== undefined) patch.role = input.role.trim() || "engineer";
    if (input.systemPrompt !== undefined) patch.systemPrompt = input.systemPrompt;
    if (input.persona !== undefined) patch.persona = input.persona;
    if (input.agentsMd !== undefined) patch.agentsMd = input.agentsMd;

    if (input.model !== undefined) {
      if (!input.model) {
        patch.model = null;
      } else {
        const settings = this.store.getLlmSettings();
        const profile =
          settings.models.find((item) => item.id === input.model) ??
          settings.models.find((item) => item.modelId === input.model);
        if (!profile) {
          throw new Error(`model is not in the configured model list: ${input.model}`);
        }
        patch.model = profile.id;
      }
    }

    if (input.permission !== undefined) {
      patch.permission = input.permission;
    }

    const updated = this.store.updateAgent(agent.id, patch);

    // DESIGN §15.6：专项审计事件（store 另写通用 agent.updated）。
    if (patch.permission !== undefined && patch.permission !== agent.permission) {
      this.store.appendEvent({
        aggregateType: "agent",
        aggregateId: agent.id,
        type: "agent.permission_changed",
        actor: "user",
        payload: { from: agent.permission, to: patch.permission },
      });
    }
    if (patch.model !== undefined && patch.model !== agent.model) {
      this.store.appendEvent({
        aggregateType: "agent",
        aggregateId: agent.id,
        type: "agent.model_changed",
        actor: "user",
        payload: { from: agent.model, to: patch.model },
      });
    }

    return updated;
  }

  /** t167：删除成员；Router/活跃 Run 由 store 拒绝，归属任务改为未分配。 */
  deleteAgent(id: string): DeleteAgentResult {
    const agent = this.store.getAgent(id);
    if (!agent) throw new Error(`member not found: ${id}`);
    if (agent.isRouter) throw new Error("Router 不能删除");
    return this.store.deleteAgent(id);
  }

  /** t167：删除任务；活跃 Run/被依赖由 store 拒绝，事件保留。 */
  deleteTask(id: string): DeleteTaskResult {
    const task = this.store.getTask(id);
    if (!task) throw new Error(`task not found: ${id}`);
    return this.tasks.deleteTask(id);
  }

  createTask(input: CreateTaskInput): Task {
    if (!input.title.trim()) throw new Error("task title is required");
    if (!this.store.getWorkspace(input.workspaceId)) {
      throw new Error(`workspace not found: ${input.workspaceId}`);
    }
    const task = this.tasks.createTask({
      workspaceId: input.workspaceId,
      title: input.title.trim(),
      description: input.description,
      acceptance: input.acceptance.filter(Boolean),
    });
    if (input.scopePaths?.length) {
      this.git.recordScope(task.id, input.workspaceId, input.scopePaths);
    }
    return task;
  }

  getSnapshot(workspaceId: string): Snapshot {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
    return {
      workspace,
      agents: this.store.listAgents(workspaceId),
      tasks: this.store.listTasks(workspaceId),
      messages: this.store.listMessages(workspaceId),
      boardEntries: this.store.listBoard(workspaceId),
      settings: this.store.getLlmSettings(),
    };
  }

  /** t179：把思考文本机翻为简体中文；失败由渲染层降级为只显示原文。 */
  getTranslationSettings(): TranslationSettings {
    return this.store.getTranslationSettings();
  }

  saveTranslationSettings(settings: TranslationSettings): TranslationSettings {
    this.translationCache.clear();
    return this.store.saveTranslationSettings(settings);
  }

  async translateText(text: string): Promise<string> {
    const settings = this.store.getTranslationSettings();
    if (!settings.enabled) return text;
    if (settings.provider === "model") return this.translateWithModel(text, settings);
    return this.translator.translate(text, settings.target || "zh-Hans");
  }

  private async translateWithModel(
    text: string,
    settings: TranslationSettings,
  ): Promise<string> {
    const cacheKey = `model:${settings.modelProfileId ?? "default"}:${settings.target}:${text}`;
    const cached = this.translationCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const llm = this.store.getLlmSettings();
    const selected = settings.modelProfileId
      ? llm.models.find((model) => model.id === settings.modelProfileId)
      : undefined;
    const profile = selected ?? resolveModelProfile(llm, llm.model);
    const provider = resolveProvider(llm, profile.providerId);
    const client = createLlmClientForModel(llm, profile);
    const target =
      settings.target === "zh-Hans" ? "Simplified Chinese" : settings.target || "Simplified Chinese";
    const chunks = splitTranslationChunks(text, 3_000);
    const translated: string[] = [];
    for (const chunk of chunks) {
      const completion = await client.complete({
        model: profile.modelId,
        messages: [
          {
            role: "system",
            content: [
              "You are a translation engine.",
              `Translate the user's reasoning into ${target}.`,
              "Preserve code, file paths, identifiers, numbers and technical terms.",
              "Return only the translated text, without explanations or quotes.",
            ].join(" "),
          },
          { role: "user", content: chunk },
        ],
        maxOutputTokens: Math.min(Math.max(profile.maxOutputTokens, 1_000), 4_000),
        temperature: 0.1,
        thinkingEnabled: false,
        thinkingStyle: thinkingStyleFor(provider, profile.modelId),
      });
      const value = completion.text.trim();
      if (!value) throw new Error("model translation returned an empty result");
      translated.push(value);
    }
    const result = translated.join("\n").trim();
    this.translationCache.set(cacheKey, result);
    if (this.translationCache.size > 200) {
      const oldest = this.translationCache.keys().next().value;
      if (oldest !== undefined) this.translationCache.delete(oldest);
    }
    return result;
  }

  listChat(
    workspaceId: string,
    agentId?: string,
    options: ChatMessagePageOptions = {},
  ): ChatMessage[] {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
    const router = this.ensureRouter(workspaceId);
    const resolvedAgent = agentId ? this.store.getAgent(agentId) : router;
    if (!resolvedAgent || resolvedAgent.workspaceId !== workspaceId) {
      throw new Error(`agent not found in workspace: ${agentId ?? "unknown"}`);
    }
    if (!options.before && !options.limit) {
      return this.store.listChatMessages(workspaceId, resolvedAgent.id, 100);
    }
    const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
    return this.store.listChatMessagesPage(
      workspaceId,
      resolvedAgent.id,
      limit,
      options.before ?? null,
    );
  }

  /**
   * t175：Chat 轨迹账本。消息来自 chat_messages；工具/上下文操作来自事件日志。
   * 只读投影，不改变会话。
   */
  getChatTrajectory(workspaceId: string, agentId?: string): ChatTrajectoryEntry[] {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
    const router = this.ensureRouter(workspaceId);
    const resolvedAgent = agentId ? this.store.getAgent(agentId) : router;
    if (!resolvedAgent || resolvedAgent.workspaceId !== workspaceId) {
      throw new Error(`agent not found in workspace: ${agentId ?? "unknown"}`);
    }
    const messages = this.store.listChatMessages(workspaceId, resolvedAgent.id, 200);
    // 轨迹必须取“最近”事件：listEvents(ASC) 在长会话里会停在最早的 500 条，
    // 让最近的思考/工具调用永远不可见。listRecentChatEvents 内部 DESC+reverse。
    // 同时按 payload.agentId 过滤，避免成员对话里混入 Router 的轨迹。
    const events = this.store
      .listRecentChatEvents(workspaceId, 500)
      .filter((event) => {
        if (
          ![
            "chat.reasoning",
            "chat.tool_call",
            "chat.tool_result",
            "chat.context_cleared",
            "chat.context_compacted",
          ].includes(event.type)
        ) {
          return false;
        }
        const payload = (event.payload ?? {}) as Record<string, unknown>;
        return typeof payload.agentId !== "string" || payload.agentId === resolvedAgent.id;
      });
    const reasoningEvents = events.filter((event) => event.type === "chat.reasoning");
    const hasReasoningEvents = reasoningEvents.length > 0;
    const firstReasoningAt = reasoningEvents
      .map((event) => event.createdAt)
      .sort((left, right) => left.localeCompare(right))[0];
    const resultByCall = new Map<string, Record<string, unknown>>();
    for (const event of events) {
      if (event.type !== "chat.tool_result") continue;
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const callId = String(payload.callId ?? "");
      if (callId) resultByCall.set(callId, payload);
    }
    const entries: ChatTrajectoryEntry[] = [];
    for (const message of messages) {
      if (
        message.role === "assistant" &&
        message.reasoning.trim() &&
        (!hasReasoningEvents || (firstReasoningAt && message.createdAt < firstReasoningAt))
      ) {
        const timestamp = Date.parse(message.createdAt);
        entries.push({
          id: `${message.id}:reasoning`,
          kind: "reasoning",
          title: "思考",
          detail: message.reasoning,
          createdAt: Number.isFinite(timestamp)
            ? new Date(Math.max(0, timestamp - 1)).toISOString()
            : message.createdAt,
        });
      }
      entries.push({
        id: message.id,
        kind: message.role,
        title:
          message.role === "user"
            ? "你"
            : message.role === "assistant"
              ? "Router"
              : "上下文摘要",
        detail: message.content,
        createdAt: message.createdAt,
      });
    }
    for (const event of events) {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      if (event.type === "chat.reasoning") {
        entries.push({
          id: `${event.id}:reasoning`,
          kind: "reasoning",
          title: "思考",
          detail: String(payload.text ?? ""),
          createdAt: event.createdAt,
          step: Number(payload.step ?? 0) || undefined,
          seq: event.seq,
        });
      } else if (event.type === "chat.tool_call") {
        const callId = String(payload.callId ?? "");
        const result = resultByCall.get(callId);
        entries.push({
          id: `${event.id}:call`,
          kind: "tool_call",
          title: String(payload.name ?? "tool"),
          detail: String(payload.arguments ?? ""),
          createdAt: event.createdAt,
          status: result ? (result.ok ? "ok" : "error") : "running",
          callId,
          step: Number(payload.step ?? 0) || undefined,
          seq: event.seq,
        });
      } else if (event.type === "chat.tool_result") {
        entries.push({
          id: `${event.id}:result`,
          kind: "tool_result",
          title: String(payload.name ?? "tool"),
          detail: payload.ok
            ? JSON.stringify(payload.value ?? null, null, 2)
            : String(payload.error ?? "工具执行失败"),
          createdAt: event.createdAt,
          status: payload.ok ? "ok" : "error",
          callId: String(payload.callId ?? ""),
          step: Number(payload.step ?? 0) || undefined,
          seq: event.seq,
        });
      } else {
        entries.push({
          id: event.id,
          kind: "context",
          title: event.type === "chat.context_cleared" ? "清空上下文" : "压缩上下文",
          detail: JSON.stringify(payload),
          createdAt: event.createdAt,
          status: "ok",
          seq: event.seq,
        });
      }
    }
    return entries.sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        (left.seq ?? 0) - (right.seq ?? 0) ||
        left.id.localeCompare(right.id),
    );
  }

  /**
   * t168：历史对话轮次只读投影。消息为骨架，事件按 agent + 时间窗口归属；
   * 不写入任何事件/表，也不进入 snapshot。
   */
  getChatTurns(
    workspaceId: string,
    agentId?: string,
    options: ChatTurnHistoryOptions = {},
  ): ChatTurnHistoryPage {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
    const router = this.store.listAgents(workspaceId).find((agent) => agent.isRouter) ?? null;
    if (!agentId && !router) {
      throw new Error(`router not found in workspace: ${workspaceId}`);
    }
    const resolvedAgent = agentId ? this.store.getAgent(agentId) : router;
    if (!resolvedAgent || resolvedAgent.workspaceId !== workspaceId) {
      throw new Error(`agent not found in workspace: ${agentId ?? "unknown"}`);
    }

    let before: { createdAt: string; id: string } | null = null;
    if (options.before) {
      let decoded = "";
      try {
        decoded = Buffer.from(options.before, "base64url").toString("utf8");
      } catch {
        decoded = "";
      }
      const separator = decoded.indexOf("|");
      if (separator <= 0 || separator === decoded.length - 1) {
        throw new Error("invalid chat turn cursor");
      }
      before = {
        createdAt: decoded.slice(0, separator),
        id: decoded.slice(separator + 1),
      };
      if (Number.isNaN(Date.parse(before.createdAt))) {
        throw new Error("invalid chat turn cursor");
      }
    }

    const messages = this.store.listChatMessagesPage(
      workspaceId,
      resolvedAgent.id,
      CHAT_TURNS_MESSAGE_LIMIT,
      before,
    );
    const events = this.store.listRecentChatEvents(workspaceId, CHAT_TURNS_EVENT_LIMIT);
    const terminalEvents = this.store.listChatTurnTerminalEvents(workspaceId, 500);
    const eventById = new Map<string, EventRecord>();
    for (const event of [...events, ...terminalEvents]) eventById.set(event.id, event);
    const mergedEvents = [...eventById.values()].sort((left, right) => left.seq - right.seq);
    return buildChatTurns(messages, mergedEvents, {
      workspaceId,
      agentId: resolvedAgent.id,
      limit: options.limit,
      includeTools: options.includeTools,
      includeReasoning: options.includeReasoning,
      hasEarlierMessages: messages.length >= CHAT_TURNS_MESSAGE_LIMIT,
    });
  }

  /** t170：清空当前 Router 对话上下文；仅 Router 流会阻塞。 */
  clearChatContext(workspaceId: string): ClearChatContextResult {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
    const router = this.ensureRouter(workspaceId);
    if (this.chatAborts.has(chatAbortKey(workspaceId, router.id))) {
      throw new Error("chat is already running");
    }
    return this.store.clearChatContext(workspaceId, router.id);
  }

  /** t170：保留最近 8 条，把更早上下文压缩为 system 摘要；仅 Router 流会阻塞。 */
  compactChatContext(workspaceId: string): CompactChatContextResult {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
    const router = this.ensureRouter(workspaceId);
    if (this.chatAborts.has(chatAbortKey(workspaceId, router.id))) {
      throw new Error("chat is already running");
    }
    return this.store.compactChatContext(workspaceId, router.id, 8);
  }

  /**
   * t175：写一次终态事件。cancelled/error 共用 idempotencyKey；
   * 失败时仍向 renderer 返回内存 terminal，但 persisted=false。
   */
  private persistChatTurnTerminal(input: {
    workspaceId: string;
    agentId: string;
    agentName: string;
    userMessageId: string;
    status: ChatTurnTerminalStatus;
    stage: ChatTurnStage;
    error?: unknown;
    tool?: { callId: string; name: string; step: number | null } | null;
  }): { terminal: ChatTurnTerminal; persisted: boolean } {
    const terminal = makeTerminal({
      status: input.status,
      stage: input.stage,
      error: input.error,
      tool: input.tool,
      at: new Date().toISOString(),
    });
    let message = terminal.message;
    let toolName = terminal.tool?.name ?? null;
    let toolCallId = terminal.tool?.callId ?? null;
    const buildPayload = (): Record<string, unknown> => ({
      version: 1,
      userMessageId: input.userMessageId,
      turnId: `turn:${input.userMessageId}`,
      agentId: input.agentId,
      status: input.status,
      stage: input.stage,
      code: terminal.code,
      message,
      retryable: terminal.retryable,
      step: terminal.tool?.step ?? null,
      toolCallId,
      toolName,
      at: terminal.at,
    });
    let payload = buildPayload();
    while (JSON.stringify(payload).length > TERMINAL_PAYLOAD_MAX) {
      if (message && message.length > 120) {
        message = terminalText(message, Math.max(80, message.length - 120));
      } else if (message) {
        message = null;
      } else if (toolName) {
        toolName = null;
        toolCallId = null;
      } else {
        break;
      }
      payload = buildPayload();
    }
    try {
      const result = this.store.appendEventIdempotent({
        aggregateType: "chat",
        aggregateId: input.workspaceId,
        type:
          input.status === "cancelled" ? "chat.turn_cancelled" : "chat.turn_error",
        actor: input.status === "cancelled" ? "user" : `agent:${input.agentName}`,
        payload,
        idempotencyKey: `chat-turn-terminal:${input.userMessageId}`,
      });
      return {
        terminal: terminalFromEvent(result.event) ?? terminal,
        persisted: true,
      };
    } catch {
      return { terminal, persisted: false };
    }
  }

  async sendChat(workspaceId: string, agentId: string, content: string): Promise<ChatMessage | null> {
    const message = content.trim();
    if (!message) throw new Error("message is required");

    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
    const router = this.ensureRouter(workspaceId);
    const agent = this.store.getAgent(agentId);
    if (!agent || agent.workspaceId !== workspaceId) {
      throw new Error(`agent not found in workspace: ${agentId}`);
    }
    const isRouter = agent.id === router.id;
    const abortKey = chatAbortKey(workspaceId, agent.id);
    if (this.chatAborts.has(abortKey)) throw new Error("chat is already running");
    const settings = this.store.getLlmSettings();
    const profile = resolveModelProfile(settings, agent.model);
    const provider = resolveProvider(settings, profile.providerId);
    const client = createLlmClientForModel(settings, profile);

    const userMessage = this.store.addChatMessage({
      workspaceId,
      agentId: agent.id,
      role: "user",
      content: message,
    });

    const history = this.store.listChatMessages(workspaceId, agent.id, 30);
    // DESIGN §15.4：满血模式注入（不改权限；预算覆盖：输出翻倍、思考拉满）。
    const fullThrottle = this.isFullThrottle(workspaceId, agent.id);
    const budget = fullThrottle ? fullThrottleBudget(profile) : null;
    const prompt = isRouter
      ? buildRouterSystemPrompt(
          workspace,
          this.store.listAgents(workspaceId),
          this.store.listTasks(workspaceId),
        )
      : buildAgentSystemPrompt(agent, workspace);
    // t64 §5.9：画布/问题块进入模型上下文前压缩为摘要，避免 JSON 挤爆上下文；
    // 同时把最近 5 张画布摘要附加到单条 system 消息末尾（不同 provider 对多 system 处理不一致）。
    const recentCanvases = isRouter ? this.recentCanvasSummary(workspaceId, agent.id) : "";
    // t170：压缩后的 system 摘要并入顶部 system，不能作为普通 user turn。
    const compactedSummaries = history
      .filter((item) => item.role === "system")
      .map((item) => item.content);
    const conversation = history.filter((item) => item.role !== "system");
    const systemContent = [
      fullThrottle ? withFullThrottle(prompt) : prompt,
      ...(isRouter ? compactedSummaries : []),
      recentCanvases,
    ]
      .filter(Boolean)
      .join("\n\n");
    const initialMessages: LlmMessage[] = [
      {
        role: "system",
        content: systemContent,
      },
      ...conversation.map(
        (item): LlmMessage => ({
          role: item.role === "assistant" ? "assistant" : "user",
          content:
            item.role === "assistant"
              ? (isRouter ? compressInteractiveForModel(item.content, item.id) : item.content)
              : item.content,
        }),
      ),
    ];

    // t171：Router 与 worker 使用同一工具 registry/policy；是否可用由 permission/审批与上下文决定。
    const chatTools = new ToolRegistry()
      .registerAll(createBuiltinTools())
      .registerAll(createMemoryTools(this.memory));
    const toolPolicy: ToolPolicy = { mode: "chat", taskId: null };
    const controller = new AbortController();
    let stage: ChatTurnStage = "model";
    let lastTool: { callId: string; name: string; step: number | null } | null = null;
    const activeTools = new Map<string, { callId: string; name: string; step: number | null }>();
    const requestApproval =
      agent.permission === "auto_risk"
        ? async (input: Parameters<NonNullable<ToolContext["requestApproval"]>>[0]) => {
            stage = "approval";
            try {
              return await this.requestRiskApproval({
                workspaceId,
                taskId: "",
                agentName: agent.name,
                ...input,
              });
            } finally {
              if (!controller.signal.aborted) {
                stage = activeTools.size > 0 ? "tool" : "model";
              }
            }
          }
        : undefined;
    const toolContext: ToolContext = {
      workspaceId,
      workspacePath: workspace.path,
      worktreePath: workspace.path,
      taskId: "",
      runId: `chat:${agent.id}`,
      agentId: agent.id,
      agentName: agent.name,
      store: this.store,
      signal: controller.signal,
      permission: agent.permission,
      requestApproval: requestApproval as ToolContext["requestApproval"],
    };

    this.chatAborts.set(abortKey, controller);

    try {
      const result = await runAgentLoop({
        client,
        model: profile.modelId,
        systemPrompt: systemContent,
        userMessage: "",
        initialMessages,
        tools: chatTools,
        toolContext,
        toolPolicy,
        maxSteps: budget ? 30 * budget.maxStepsFactor : 12,
        maxOutputTokens: budget?.maxOutputTokens ?? profile.maxOutputTokens,
        reasoningEffort:
          budget?.reasoningEffort ??
          (profile.thinkingEnabled ? profile.thinkingEffort : undefined),
        thinkingEnabled: profile.thinkingEnabled,
        thinkingStyle: thinkingStyleFor(provider, profile.modelId),
        signal: controller.signal,
        onTextDelta: (text) =>
          this.emitChat({ type: "delta", workspaceId, agentId: agent.id, text }),
        onReasoningDelta: (text) =>
          this.emitChat({ type: "reasoning", workspaceId, agentId: agent.id, text }),
        // t173：把工具调用/结果实时推给 chat UI。
        onEvent: (type, payload) => {
          const data = (payload ?? {}) as Record<string, unknown>;
          if (type === "assistant.reasoning") {
            if (activeTools.size === 0) stage = "model";
            const step = Number(data.step ?? 0);
            const text = String(data.text ?? "");
            this.emitChat({
              type: "reasoning_segment",
              workspaceId,
              agentId: agent.id,
              step,
              text,
            });
            try {
              this.store.appendEvent({
                aggregateType: "chat",
                aggregateId: workspaceId,
                type: "chat.reasoning",
                actor: `agent:${agent.name}`,
                payload: { agentId: agent.id, step, text: text.slice(0, 8_000) },
              });
            } catch {
              // Trajectory persistence is best-effort; never block chat.
            }
          } else if (type === "tool.call") {
            const step = Number(data.step ?? 0);
            stage = "tool";
            const tool = {
              callId: String(data.id ?? ""),
              name: String(data.name ?? ""),
              step: Number.isFinite(step) ? step : null,
            };
            lastTool = tool;
            activeTools.set(tool.callId, tool);
            this.emitChat({
              type: "tool_call",
              workspaceId,
              agentId: agent.id,
              callId: String(data.id ?? ""),
              name: String(data.name ?? ""),
              arguments: String(data.arguments ?? ""),
              step,
            });
            try {
              this.store.appendEvent({
                aggregateType: "chat",
                aggregateId: workspaceId,
                type: "chat.tool_call",
                actor: `agent:${agent.name}`,
                payload: {
                  agentId: agent.id,
                  callId: String(data.id ?? ""),
                  name: String(data.name ?? ""),
                  arguments: String(data.arguments ?? "").slice(0, 8_000),
                  step,
                },
              });
            } catch {
              // Trajectory persistence is best-effort; never block chat.
            }
          } else if (type === "tool.result") {
            const step = Number(data.step ?? 0);
            activeTools.delete(String(data.id ?? ""));
            if (activeTools.size === 0 && !controller.signal.aborted) {
              stage = "model";
              lastTool = null;
            } else if (activeTools.size > 0) {
              stage = "tool";
            }
            this.emitChat({
              type: "tool_result",
              workspaceId,
              agentId: agent.id,
              callId: String(data.id ?? ""),
              name: String(data.name ?? ""),
              ok: Boolean(data.ok),
              value: data.value,
              error: data.error == null ? undefined : String(data.error),
              step,
            });
            try {
              this.store.appendEvent({
                aggregateType: "chat",
                aggregateId: workspaceId,
                type: "chat.tool_result",
                actor: `agent:${agent.name}`,
                payload: {
                  agentId: agent.id,
                  callId: String(data.id ?? ""),
                  name: String(data.name ?? ""),
                  ok: Boolean(data.ok),
                  value: limitPayload(data.value),
                  error: data.error == null ? null : String(data.error),
                  step,
                },
              });
            } catch {
              // Trajectory persistence is best-effort; never block chat.
            }
          }
        },
      });
      stage = "persist";
      const assistant = this.store.addChatMessage({
        workspaceId,
        agentId: agent.id,
        role: "assistant",
        content: result.text.trim() || "（无回复）",
        reasoning: result.reasoning.trim(),
      });
      // t64 §9.4：仅 Router 落库后 ingest 画布/提问；成员对话不得创建提问/画布。
      if (isRouter) {
        try {
          this.ingestAssistantInteractive(workspaceId, agent.id, assistant);
        } catch (error) {
          const code = safeErrorSummary(error, 120);
          this.store.appendEvent({
            aggregateType: "chat",
            aggregateId: assistant.id,
            type: "chat.interactive_ingest_failed",
            actor: "Router",
            payload: { messageId: assistant.id, code },
          });
        }
      }
      this.emitChat({ type: "done", workspaceId, agentId: agent.id, message: assistant });
      return assistant;
    } catch (error) {
      if (controller.signal.aborted) {
        const { terminal, persisted } = this.persistChatTurnTerminal({
          workspaceId,
          agentId: agent.id,
          agentName: agent.name,
          userMessageId: userMessage.id,
          status: "cancelled",
          stage,
          tool: lastTool,
        });
        this.emitChat({
          type: "cancelled",
          workspaceId,
          agentId: agent.id,
          userMessageId: userMessage.id,
          terminal,
          terminalPersisted: persisted,
        });
        return null;
      }
      const errorMessage = safeErrorSummary(error);
      const { terminal, persisted } = this.persistChatTurnTerminal({
        workspaceId,
        agentId: agent.id,
        agentName: agent.name,
        userMessageId: userMessage.id,
        status: "error",
        stage,
        error,
        tool: lastTool,
      });
      this.emitChat({
        type: "error",
        workspaceId,
        agentId: agent.id,
        error: errorMessage,
        userMessageId: userMessage.id,
        terminal,
        terminalPersisted: persisted,
      });
      throw error;
    } finally {
      this.chatAborts.delete(abortKey);
    }
  }

  cancelChat(workspaceId: string, agentId: string): void {
    // chat 审批的 taskId 为空：只取消本 workspace 的 chat 审批。
    this.denyPendingApprovals({ workspaceId, taskId: "" });
    this.chatAborts.get(chatAbortKey(workspaceId, agentId))?.abort();
  }

  /** DESIGN §15.4：满血模式开关——只注入提示/预算，不碰权限；无工具暴露给 Agent。 */
  setFullThrottle(workspaceId: string, agentId: string, enabled: boolean): void {
    const key = `${workspaceId}:${agentId}`;
    if (enabled) this.fullThrottle.add(key);
    else this.fullThrottle.delete(key);
    this.store.appendEvent({
      aggregateType: "workspace",
      aggregateId: workspaceId,
      type: "session.full_throttle_changed",
      actor: "user",
      payload: { agentId, enabled },
    });
  }

  isFullThrottle(workspaceId: string, agentId: string): boolean {
    return this.fullThrottle.has(`${workspaceId}:${agentId}`);
  }

  // ---------- t58 IF-05：auto_risk 高风险人类审批（DESIGN §15.3 第 4 条） ----------

  /** 主进程 → renderer 审批弹窗（仅监听器是人类 UI 链路，Agent 无法触达）。 */
  onRiskApproval(listener: (request: RiskApprovalRequest) => void): () => void {
    this.approvalListeners.add(listener);
    return () => this.approvalListeners.delete(listener);
  }

  /** 发起一次审批请求：renderer 人工批准/拒绝；超时（默认 120s）按未批准处理。单次生效。 */
  requestRiskApproval(input: {
    workspaceId: string;
    taskId: string;
    agentName: string;
    toolName: string;
    target: string;
    risk: "low" | "medium" | "high";
    reason: string;
  }): Promise<RiskApprovalResult> {
    return new Promise((resolve) => {
      const requestId = `appr_${Date.now().toString(36)}_${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      const request: RiskApprovalRequest = {
        requestId,
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        agentName: input.agentName,
        toolName: input.toolName,
        target: input.target,
        risk: input.risk,
        reason: input.reason,
        createdAt: new Date().toISOString(),
      };
      const timer = setTimeout(() => {
        this.pendingApprovals.delete(requestId);
        resolve({ approved: false, outcome: "timeout" });
      }, RISK_APPROVAL_TIMEOUT_MS);
      this.pendingApprovals.set(requestId, {
        resolve,
        timer,
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        request,
      });
      for (const listener of this.approvalListeners) {
        try {
          listener(request);
        } catch {
          // ignore listener errors
        }
      }
    });
  }

  /**
   * 取消会话/Run 时终止其待审批请求：UI 弹窗立即失效，且迟到的批准无法再执行工具。
   * taskId="" 表示 chat 审批（无任务）；按 workspace + task 精确过滤，避免误伤其他任务。
   */
  private denyPendingApprovals(filter: { workspaceId: string; taskId?: string }): void {
    for (const [requestId, pending] of [...this.pendingApprovals.entries()]) {
      if (pending.workspaceId !== filter.workspaceId) continue;
      if (filter.taskId !== undefined && pending.taskId !== filter.taskId) continue;
      this.pendingApprovals.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve({ approved: false, outcome: "denied" });
    }
  }

  /**
   * 窗口重载/重新打开后拉取未决审批：事件型推送只发一次，若当时 renderer
   * 尚未订阅（或窗口被关闭）会丢失，120s 后静默超时。
   */
  listPendingRiskApprovals(): RiskApprovalRequest[] {
    return [...this.pendingApprovals.values()].map((pending) => pending.request);
  }

  /** renderer 人工回执：requestId 一次性消费（不存在的 id 直接拒绝，防重放/残留）。 */
  respondRiskApproval(requestId: string, approved: boolean): boolean {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) return false;
    this.pendingApprovals.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve({ approved, outcome: approved ? "approved" : "denied" });
    return true;
  }

  // ---------- t64：交互画布 / 提问表单（设计 §9.4） ----------

  /**
   * 主进程 ingest：解析 assistant 消息中的 deer-canvas / deer-question 块。
   * - 合法画布 → chat_artifacts 索引（P0 渲染不依赖）；
   * - 合法提问 → chat_questions（pending，可带 expiresAt）；
   * - 非法块 → chat.interactive_invalid 审计事件（不落库、不阻塞对话）；
   * - 幂等：同一 (messageId, blockIndex) 只写一次、只发一次事件。
   */
  ingestAssistantInteractive(
    workspaceId: string,
    agentId: string,
    message: ChatMessage,
  ): { artifacts: number; questions: number; errors: InteractiveError[] } {
    const blocks = parseChatContent(message.content, {
      role: "assistant",
      messageId: message.id,
      complete: true,
    });
    let artifacts = 0;
    let questions = 0;
    const errors: InteractiveError[] = [];

    for (const block of blocks) {
      if (block.type === "canvas") {
        if (this.store.getCanvasArtifact(workspaceId, block.key)) continue;
        this.store.saveCanvasArtifact({
          id: block.key,
          workspaceId,
          agentId,
          messageId: message.id,
          blockIndex: block.blockIndex,
          kind: block.artifact.kind,
          title: block.artifact.title,
          protocolVersion: block.artifact.version,
          payload: block.artifact,
          createdAt: message.createdAt,
        });
        artifacts += 1;
        this.store.appendEvent({
          aggregateType: "chat",
          aggregateId: block.key,
          type: "chat.artifact_ingested",
          actor: "Router",
          payload: {
            artifactId: block.key,
            kind: block.artifact.kind,
            nodes: block.artifact.nodes.length,
            edges: block.artifact.edges.length,
          },
        });
        continue;
      }
      if (block.type === "question") {
        if (this.store.getChatQuestion(block.key)) continue;
        const expiresAt = questionExpiresAt(message.createdAt, block.question.timeoutSec);
        this.store.saveChatQuestion({
          id: block.key,
          workspaceId,
          agentId,
          messageId: message.id,
          blockIndex: block.blockIndex,
          title: block.question.title,
          payload: block.question,
          createdAt: message.createdAt,
          expiresAt,
        });
        questions += 1;
        this.store.appendEvent({
          aggregateType: "chat",
          aggregateId: block.key,
          type: "chat.question_created",
          actor: "Router",
          payload: {
            questionId: block.key,
            fieldCount: block.question.fields.length,
            expiresAt,
          },
        });
        continue;
      }
      if (block.type === "canvas_error" || block.type === "question_error") {
        errors.push(block.error);
        this.store.appendEvent({
          aggregateType: "chat",
          aggregateId: message.id,
          type: "chat.interactive_invalid",
          actor: "Router",
          payload: {
            messageId: message.id,
            blockIndex: block.blockIndex,
            kind: block.type === "canvas_error" ? "canvas" : "question",
            code: block.error.code,
          },
        });
      }
    }
    return { artifacts, questions, errors };
  }

  /** 问题列表（含惰性过期清算；设计 §6.4）。 */
  listChatQuestions(workspaceId: string, agentId?: string): ChatQuestionRecord[] {
    this.expireQuestions(workspaceId);
    return this.store.listChatQuestions(workspaceId, agentId);
  }

  private expireQuestions(workspaceId: string): string[] {
    const expired = this.store.expireChatQuestions(workspaceId, new Date().toISOString());
    for (const questionId of expired) {
      this.store.appendEvent({
        aggregateType: "chat",
        aggregateId: questionId,
        type: "chat.question_expired",
        actor: "system",
        payload: { questionId },
      });
    }
    return expired;
  }

  answerChatQuestion(input: AnswerChatQuestionInput): AnswerChatQuestionResult {
    const question = this.store.getChatQuestion(input.questionId);
    if (!question) {
      return { ok: false, code: "E_NOT_FOUND", message: "问题不存在或已被清理" };
    }
    if (question.workspaceId !== input.workspaceId) {
      return { ok: false, code: "E_WORKSPACE_MISMATCH", message: "问题不属于当前工作区" };
    }
    // E_BUSY 在标记 answered 之前检查：仅 Router 流会阻塞提问回答。
    const busyRouter = this.ensureRouter(input.workspaceId);
    if (this.chatAborts.has(chatAbortKey(input.workspaceId, busyRouter.id))) {
      return { ok: false, code: "E_BUSY", message: "Router 正在回复，请稍后再提交" };
    }
    const now = new Date().toISOString();
    if (question.status === "answered") {
      return {
        ok: true,
        changed: false,
        question,
        answerText: formatQuestionAnswer(question.payload, question.answer?.values ?? {}),
      };
    }
    if (question.status === "cancelled") {
      return { ok: false, code: "E_CLOSED", message: "该问题已取消" };
    }
    if (question.status === "expired") {
      return { ok: false, code: "E_EXPIRED", message: "该问题已过期" };
    }
    if (question.expiresAt && question.expiresAt <= now) {
      this.expireQuestions(question.workspaceId);
      return { ok: false, code: "E_EXPIRED", message: "该问题已过期" };
    }

    const validated = validateQuestionAnswers(question.payload, input.values);
    if (!validated.ok) {
      return {
        ok: false,
        code: "E_INVALID_ANSWER",
        message: "回答未通过校验",
        fieldErrors: validated.errors,
      };
    }
    const answer = { values: validated.values, answeredAt: now };
    const bytes = new TextEncoder().encode(JSON.stringify(answer)).length;
    if (bytes > QUESTION_LIMITS.answerBytes) {
      return { ok: false, code: "E_TOO_LARGE", message: "回答内容过长，请精简" };
    }

    const changed = this.store.answerChatQuestion({
      questionId: question.id,
      answer,
      answeredAt: now,
    });
    if (!changed) {
      const latest = this.store.getChatQuestion(question.id);
      if (!latest) {
        return { ok: false, code: "E_NOT_FOUND", message: "问题不存在或已被清理" };
      }
      if (latest.status === "answered") {
        this.store.appendEvent({
          aggregateType: "chat",
          aggregateId: latest.id,
          type: "chat.question_answered",
          actor: "user",
          payload: { questionId: latest.id, changed: false, fieldIds: [] },
        });
        return {
          ok: true,
          changed: false,
          question: latest,
          answerText: formatQuestionAnswer(latest.payload, latest.answer?.values ?? {}),
        };
      }
      if (latest.status === "expired") {
        return { ok: false, code: "E_EXPIRED", message: "该问题已过期" };
      }
      return { ok: false, code: "E_CLOSED", message: "该问题已结束" };
    }

    const updated = this.store.getChatQuestion(question.id);
    if (!updated) {
      return { ok: false, code: "E_NOT_FOUND", message: "问题不存在或已被清理" };
    }
    const answerText = formatQuestionAnswer(updated.payload, validated.values);
    this.store.appendEvent({
      aggregateType: "chat",
      aggregateId: updated.id,
      type: "chat.question_answered",
      actor: "user",
      payload: { questionId: updated.id, changed: true, fieldIds: Object.keys(validated.values) },
    });
    return { ok: true, changed: true, question: updated, answerText };
  }

  cancelChatQuestion(input: CancelChatQuestionInput): CancelChatQuestionResult {
    const question = this.store.getChatQuestion(input.questionId);
    if (!question) {
      return { ok: false, code: "E_NOT_FOUND", message: "问题不存在或已被清理" };
    }
    if (question.workspaceId !== input.workspaceId) {
      return { ok: false, code: "E_WORKSPACE_MISMATCH", message: "问题不属于当前工作区" };
    }
    if (question.status === "cancelled") {
      return { ok: true, question };
    }
    if (question.status === "answered") {
      return { ok: false, code: "E_CLOSED", message: "该问题已回答，不能取消" };
    }
    if (question.status === "expired") {
      return { ok: false, code: "E_EXPIRED", message: "该问题已过期" };
    }
    const finishedAt = new Date().toISOString();
    const changed = this.store.cancelChatQuestion({
      questionId: question.id,
      finishedAt,
    });
    if (!changed) {
      const latest = this.store.getChatQuestion(question.id);
      if (latest?.status === "cancelled") return { ok: true, question: latest };
      if (latest?.status === "expired") {
        return { ok: false, code: "E_EXPIRED", message: "该问题已过期" };
      }
      return { ok: false, code: "E_CLOSED", message: "该问题已结束" };
    }
    const updated = this.store.getChatQuestion(question.id);
    if (!updated) {
      return { ok: false, code: "E_NOT_FOUND", message: "问题不存在或已被清理" };
    }
    this.store.appendEvent({
      aggregateType: "chat",
      aggregateId: updated.id,
      type: "chat.question_cancelled",
      actor: "user",
      payload: { questionId: updated.id },
    });
    return { ok: true, question: updated };
  }

  listChatArtifacts(workspaceId: string, agentId?: string): ChatArtifactRecord[] {
    return this.store.listCanvasArtifacts(workspaceId, agentId, 100);
  }

  getChatArtifact(workspaceId: string, artifactId: string): ChatArtifactRecord | null {
    return this.store.getCanvasArtifact(workspaceId, artifactId);
  }

  /** 最近画布摘要（进入 Router system 消息末尾；设计 §5.9）。 */
  private recentCanvasSummary(workspaceId: string, agentId: string): string {
    const artifacts = this.store.listCanvasArtifacts(workspaceId, agentId, 5);
    if (artifacts.length === 0) return "";
    return [
      "Recent canvases for this conversation:",
      ...artifacts.map(
        (artifact) =>
          `- ${artifact.id} "${artifact.title}" (${artifact.kind}, ${artifact.payload.nodes.length} nodes)`,
      ),
    ].join("\n");
  }

  getContext(workspaceId: string, agentId?: string, taskId?: string): ContextSnapshot {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
    const agents = this.store.listAgents(workspaceId);
    const tasks = this.store.listTasks(workspaceId);
    const router = this.ensureRouter(workspaceId);
    const task = taskId ? this.store.getTask(taskId) : null;
    if (taskId && (!task || task.workspaceId !== workspaceId)) {
      throw new Error(`task not found in workspace: ${taskId}`);
    }
    const explicitAgent = agentId ? this.store.getAgent(agentId) : null;
    if (agentId && (!explicitAgent || explicitAgent.workspaceId !== workspaceId)) {
      throw new Error(`agent not found in workspace: ${agentId}`);
    }
    const agent = agentId
      ? explicitAgent
      : task?.ownerId
        ? this.store.getAgent(task.ownerId)
        : router;
    if (!agent) throw new Error(`agent not found: ${agentId ?? "unknown"}`);

    const settings = this.store.getLlmSettings();
    const profile = resolveModelProfile(settings, agent.model);
    const provider = resolveProvider(settings, profile.providerId);
    const sections: ContextSection[] = [];
    const push = (
      id: string,
      title: string,
      kind: ContextSection["kind"],
      content: string,
      meta?: string,
    ) => {
      const text = content.trim();
      if (!text) return;
      sections.push({
        id,
        title,
        kind,
        content: text,
        tokens: estimateTokens(text),
        meta,
      });
    };

    if (task) {
      push("system", "任务系统提示", "system", buildWorkerSystemPrompt(agent, task, workspace));
      push("persona", "人格", "persona", agent.persona);
      push("agents", "AGENTS.md", "agents", agent.agentsMd);
      push("workspace", "工作区概述", "workspace", workspace.overview ?? "");      push(
        "task",
        "任务上下文",
        "task",
        [
          `Task: ${task.title}`,
          `Status: ${task.status}`,
          `Description: ${task.description || "(none)"}`,
          `Acceptance:\n${
            task.acceptance.length
              ? task.acceptance.map((item) => `- ${item}`).join("\n")
              : "(none)"
          }`,
          `Depends on: ${task.dependsOn.length ? task.dependsOn.join(", ") : "(none)"}`,
        ].join("\n"),
      );
    } else {
      push("system", "Router 系统提示", "system", buildRouterSystemPrompt(workspace, agents, tasks));
      push("workspace", "工作区概述", "workspace", workspace.overview ?? "");
    }

    if (this.memory.available) {
      try {
        const memoryContext = this.memory.buildContext({
          workspaceId,
          agentId: agent.id,
          taskId: task?.id ?? null,
          maxTokens: 600,
        });
        push(
          "memory",
          "记忆上下文",
          "memory",
          memoryContext.text,
          `${memoryContext.hits.length} 条命中 · ${memoryContext.usedTokens}/${memoryContext.maxTokens} tokens${
            memoryContext.truncated ? ` · 已截断 ${memoryContext.omitted}` : ""
          }`,
        );
      } catch {
        // Memory is optional; context panel must not fail.
      }
    }

    push(
      "model",
      "模型参数",
      "system",
      [
        `Provider: ${provider.name}`,
        `Model: ${profile.modelId}`,
        `Images: ${profile.supportsImages ? "enabled" : "disabled"}`,
        `Context window: ${profile.contextWindow}`,
        `Max output: ${profile.maxOutputTokens}`,
        `Thinking: ${profile.thinkingEnabled ? profile.thinkingEffort : "off"}`,
      ].join("\n"),
    );

    const history = this.store.listChatMessages(workspaceId, agent.id, 20);
    push(
      "history",
      "对话历史",
      "history",
      history.map((item) => `${item.role}: ${item.content}`).join("\n\n"),
      `${history.length} 条`,
    );

    // t64 §5.9：交互画布与提问摘要（复用 kind=history，上下文面板无需新增 UI 类型）。
    const artifacts = this.store.listCanvasArtifacts(workspaceId, agent.id, 5);
    const questions = this.listChatQuestions(workspaceId, agent.id);
    const pendingQuestions = questions.filter((question) => question.status === "pending");
    const answeredQuestions = questions.filter((question) => question.status === "answered");
    push(
      "interactive",
      "交互画布与提问",
      "history",
      [
        ...artifacts.map(
          (artifact) =>
            `[画布] ${artifact.title}（${artifact.kind}，${artifact.payload.nodes.length} 节点）id=${artifact.id}`,
        ),
        ...pendingQuestions.map(
          (question) =>
            `[待回答] ${question.title}（${question.payload.fields.length} 字段）id=${question.id}`,
        ),
        ...answeredQuestions
          .slice(-3)
          .map((question) => `[已回答] ${question.title} id=${question.id}`),
      ].join("\n"),
      `${artifacts.length} 张画布 · ${pendingQuestions.length} 个待回答`,
    );

    const board = this.store.listBoard(workspaceId, undefined, 10);
    push(
      "board",
      "团队黑板",
      "memory",
      board.map((entry) => `[${entry.board}/${entry.kind}] ${entry.content}`).join("\n\n"),
      `${board.length} 条`,
    );

    const memos = this.store.searchMemos(workspaceId, "", 10, agent.id);
    push(
      "memos",
      "成员备忘录",
      "memory",
      memos.map((memo) => `[${memo.kind}] ${memo.content}`).join("\n\n"),
      `${memos.length} 条`,
    );

    const tools = new ToolRegistry()
      .registerAll(createBuiltinTools())
      .registerAll(createMemoryTools(this.memory))
      .list({ mode: "chat", taskId: null });

    return {
      agent,
      providerName: provider.name,
      model: profile.modelId,
      contextWindow: profile.contextWindow,
      totalTokens: sections.reduce((sum, section) => sum + section.tokens, 0),
      sections,
      tools,
      taskTitle: task?.title ?? null,
    };
  }

  async plan(workspaceId: string, goal: string): Promise<Task[]> {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
    if (!goal.trim()) throw new Error("goal is required");

    const settings = this.store.getLlmSettings();
    const profile = resolveModelProfile(settings, settings.model);
    const provider = resolveProvider(settings, profile.providerId);
    const client = createLlmClientForModel(settings, profile);
    const completion = await client.complete({
      model: profile.modelId,
      maxOutputTokens: profile.maxOutputTokens,
      reasoningEffort: profile.thinkingEnabled ? profile.thinkingEffort : undefined,
      thinkingEnabled: profile.thinkingEnabled,
      thinkingStyle: thinkingStyleFor(provider, profile.modelId),
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content: [
            "ROUTER_PLANNER",
            "You are the planning mode of Router in DeerSuperGroup.",
            "Return JSON only, with this shape:",
            '{"tasks":[{"title":"...","description":"...","acceptance":["..."],"dependsOn":[]}]}',
            "dependsOn contains zero-based indexes of earlier tasks.",
            "Keep the plan small: 2-4 tasks.",
          ].join("\n"),
        },
        {
          role: "user",
          content: [
            `WORKSPACE: ${workspace.name}`,
            `PATH: ${workspace.path}`,
            `OVERVIEW:\n${workspace.overview ?? "(no overview yet)"}`,
            `GOAL:\n${goal.trim()}`,
          ].join("\n\n"),
        },
      ],
    });

    let plan: ReturnType<typeof parsePlan>;
    try {
      plan = parsePlan(completion.text);
    } catch {
      plan = [
        {
          title: goal.trim().slice(0, 80),
          description: goal.trim(),
          acceptance: ["完成目标并给出结果说明"],
          dependsOn: [],
        },
      ];
    }

    const created = this.store.withTransaction(() => {
      const tasks = plan.map((item) =>
        this.tasks.createTask({
          workspaceId,
          title: item.title,
          description: item.description,
          acceptance: item.acceptance,
        }),
      );

      plan.forEach((item, index) => {
        const dependsOn = item.dependsOn
          .map((depIndex) => tasks[depIndex]?.id)
          .filter((id): id is string => Boolean(id));
        if (dependsOn.length) {
          this.tasks.setDependencies(tasks[index].id, dependsOn, {
            reason: "router.plan",
            actor: "Router",
          });
        }
      });

      this.store.appendEvent({
        aggregateType: "workspace",
        aggregateId: workspaceId,
        type: "router.plan",
        actor: "Router",
        payload: { goal, tasks: tasks.map((task) => task.id) },
      });
      return tasks;
    });
    return created.map((task) => this.store.getTask(task.id) ?? task);
  }

  /**
   * P0-4：只读规划预览。只调用 LLM/parse/validate，不 createTask、不 append event、
   * 不 refresh、不选任务。
   */
  async previewPlan(workspaceId: string, source: PlanSource): Promise<PreviewPlanResult> {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
    const sourceIssues = planSourceIssues(source);
    if (sourceIssues.some((issue) => issue.severity === "error")) {
      return { ok: false, issues: sourceIssues };
    }
    const settings = this.store.getLlmSettings();
    const profile = resolveModelProfile(settings, settings.model);
    const provider = resolveProvider(settings, profile.providerId);
    const client = createLlmClientForModel(settings, profile);
    try {
      const completion = await client.complete({
        model: profile.modelId,
        maxOutputTokens: profile.maxOutputTokens,
        reasoningEffort: profile.thinkingEnabled ? profile.thinkingEffort : undefined,
        thinkingEnabled: profile.thinkingEnabled,
        thinkingStyle: thinkingStyleFor(provider, profile.modelId),
        temperature: 0.2,
        messages: [
          { role: "system", content: PLAN_DRAFT_SYSTEM_PROMPT },
          {
            role: "user",
            content: [
              `WORKSPACE: ${workspace.name}`,
              `PATH: ${workspace.path}`,
              buildPlanDraftPrompt(source),
            ].join("\n\n"),
          },
        ],
      });
      const tasks = parsePlanDraft(completion.text);
      const draft: PlanDraft = { source, tasks };
      const issues = validatePlanDraft(tasks, {
        agents: this.store.listAgents(workspaceId),
      });
      return { ok: true, draft, issues };
    } catch (error) {
      return {
        ok: false,
        issues: [],
        error: error instanceof Error && error.message === "PLAN_UNPARSEABLE"
          ? "PLAN_UNPARSEABLE"
          : "PLAN_GENERATION_FAILED",
      };
    }
  }

  /**
   * P0-4：确认后在一个 Store 事务里创建整张 DAG。
   * idempotencyKey 已存在时返回同一批 task，不重复插入；任一失败全回滚。
   */
  confirmPlan(input: ConfirmPlanRequest): ConfirmPlanResult {
    const workspace = this.store.getWorkspace(input.workspaceId);
    if (!workspace) throw new Error(`workspace not found: ${input.workspaceId}`);
    if (!input.idempotencyKey.trim()) throw new Error("idempotencyKey is required");
    const sourceErrors = planSourceIssues(input.source).filter(
      (issue) => issue.severity === "error",
    );
    if (sourceErrors.length > 0) {
      throw new Error(`PLAN_SOURCE_INVALID: ${sourceErrors.map((issue) => issue.code).join(",")}`);
    }
    if (input.source.digest !== input.sourceDigest) {
      throw new Error("PLAN_SOURCE_CHANGED");
    }
    if (!Array.isArray(input.tasks) || input.tasks.length === 0) {
      throw new Error("PLAN_INVALID: empty plan");
    }
    const agents = this.store.listAgents(input.workspaceId);
    const issues = validatePlanDraft(input.tasks, { agents });
    const errors = issues.filter((issue) => issue.severity === "error");
    if (errors.length > 0) {
      throw new Error(`PLAN_INVALID: ${errors.map((issue) => issue.code).join(",")}`);
    }
    if (hasHighRiskTask(input.tasks) && !input.ackHighRisk) {
      throw new Error("PLAN_HIGH_RISK_UNACKNOWLEDGED");
    }

    const idempotencyKey = `plan.confirm:${input.idempotencyKey}`;
    return this.store.withTransaction(() => {
      const existing = this.store.db
        .prepare("SELECT payload FROM events WHERE idempotency_key = ? AND type = 'router.plan'")
        .get(idempotencyKey) as { payload?: string } | undefined;
      if (existing?.payload) {
        try {
          const payload = JSON.parse(existing.payload) as { tasks?: string[] };
          const tasks = (payload.tasks ?? [])
            .map((id) => this.store.getTask(id))
            .filter((task): task is Task => Boolean(task));
          return { tasks, alreadyConfirmed: true };
        } catch {
          throw new Error("PLAN_IDEMPOTENCY_CORRUPT");
        }
      }

      const created = input.tasks.map((task) =>
        this.tasks.createTask({
          workspaceId: input.workspaceId,
          title: task.title.trim(),
          description: task.description,
          acceptance: task.acceptance,
          ownerId: task.ownerId,
          // priority 必须进入 task.created 快照；裸 SQL 更新会在 rebuild 后丢失。
          priority: task.priority,
        }),
      );
      const byDraftId = new Map(input.tasks.map((task, index) => [task.id, created[index]!.id]));
      input.tasks.forEach((task, index) => {
        const id = created[index]!.id;
        const dependsOn = task.dependsOn
          .map((draftId) => byDraftId.get(draftId))
          .filter((value): value is string => Boolean(value));
        this.tasks.setDependencies(id, dependsOn, {
          reason: "plan.confirm",
          actor: "Router",
        });
      });
      const taskIds = created.map((task) => task.id);
      this.store.appendEventIdempotent({
        aggregateType: "workspace",
        aggregateId: input.workspaceId,
        type: "router.plan",
        actor: "Router",
        payload: {
          goal: input.tasks.map((task) => task.title).join("；"),
          tasks: taskIds,
          sourceDigest: input.sourceDigest,
          draftFingerprint: planDraftFingerprint({
            source: {
              goal: "",
              goalSource: "edited",
              messages: [],
              summary: "",
              overview: "",
              characterCount: 0,
              digest: input.sourceDigest,
            },
            tasks: input.tasks,
          }),
        },
        idempotencyKey,
        schemaVersion: 1,
      });
      return {
        tasks: taskIds
          .map((id) => this.store.getTask(id))
          .filter((task): task is Task => Boolean(task)),
        alreadyConfirmed: false,
      };
    });
  }

  // ---------------------------------------------------------------- kernel
  // t68：任务执行统一走 ExecutionKernel（事件/状态机/调度/重试/恢复）。
  // runTask 保留为兼容别名（入队 + 等待终态）；旧 UI/IPC 无需改动。

  async runTask(taskId: string): Promise<void> {
    await this.kernel.runTask(taskId);
  }

  startTask(taskId: string): Task {
    return this.kernel.startTask(taskId);
  }

  cancelTask(taskId: string): Task {
    const task = this.store.getTask(taskId);
    if (task) this.denyPendingApprovals({ workspaceId: task.workspaceId, taskId });
    return this.kernel.cancelTask(taskId);
  }

  retryTask(taskId: string): Task {
    return this.kernel.retryTask(taskId);
  }

  /** t83 F5：reviewPolicy=required 的批准/拒绝（IPC/UI 由 t69 接入）。 */
  reviewTask(
    taskId: string,
    decision: "approve" | "reject",
    options: { reviewer?: string; notes?: string } = {},
  ): Task {
    return this.kernel.reviewTask(taskId, decision, options);
  }

  cancelRun(runId: string): Run {
    const run = this.store.getRun(runId);
    const task = run ? this.store.getTask(run.taskId) : null;
    if (task) this.denyPendingApprovals({ workspaceId: task.workspaceId, taskId: task.id });
    return this.kernel.cancelRun(runId);
  }

  listRuns(taskId: string): Run[] {
    return this.kernel.listRuns(taskId);
  }

  pauseScheduler(workspaceId: string, reason?: string): SchedulerSnapshot {
    return this.kernel.pauseScheduler(workspaceId, reason);
  }

  resumeScheduler(workspaceId: string): SchedulerSnapshot {
    return this.kernel.resumeScheduler(workspaceId);
  }

  getScheduler(workspaceId: string): SchedulerSnapshot {
    return this.kernel.getScheduler(workspaceId);
  }

  rebuildProjections(): ReturnType<ExecutionKernel["rebuildProjections"]> {
    return this.kernel.rebuildProjections();
  }

  // ---------------------------------------------------------- watchdog API

  getWatchdogSnapshot(workspaceId: string): WatchdogResult<WatchdogSnapshot> {
    return this.watchdog.getSnapshot(workspaceId);
  }

  getWatchdogCosts(workspaceId: string): WatchdogResult<CostSnapshot> {
    return this.watchdog.getCosts(workspaceId);
  }

  getRunHandoff(workspaceId: string, runId: string): WatchdogResult<RunHandoff | null> {
    return this.watchdog.getRunHandoff(workspaceId, runId);
  }

  ackWatchdogAlert(workspaceId: string, alertId: string): WatchdogResult<WatchdogAlert> {
    return this.watchdog.ackAlert(workspaceId, alertId);
  }

  resolveWatchdogAlert(workspaceId: string, alertId: string): WatchdogResult<WatchdogAlert> {
    return this.watchdog.resolveAlert(workspaceId, alertId);
  }

  releaseWatchdogTaskHold(
    workspaceId: string,
    taskId: string,
    reason?: WatchdogHoldReason,
    all = false,
  ): WatchdogResult<void> {
    return this.watchdog.releaseTaskHold(workspaceId, taskId, reason, all);
  }

  setWatchdogBudget(input: SetBudgetInput) {
    return this.watchdog.setBudget(input);
  }

  setWatchdogFallback(input: SetFallbackChainInput): WatchdogResult<FallbackChain> {
    return this.watchdog.setFallbackChain(input);
  }

  getWatchdogHealth(): WatchdogHealth {
    return this.watchdog.getHealth();
  }

  /** 内核执行器：一次 Run 的 LLM/工具执行（不含生命周期/状态写入，由 kernel 负责）。 */
  private async executeRun(ctx: RunExecutionContext): Promise<RunExecutionResult> {
    const { run, task, agent } = ctx;
    // The beforeStart hook prepared the runtime worktree synchronously and the
    // kernel wrote it into run.started/run projection; consume it here.
    const worktreePath = run.sandboxId?.startsWith("git:") ? run.sandboxId.slice(4) : null;
    const finalize = (status: FinalizeRunInput["status"]) => {
      void this.git.finalizeRun({ runId: run.id, taskId: task.id, status }).catch(() => {
        // Git finalization must never change kernel terminal state
      });
    };
    try {
      const result = await this.executeRunCore(ctx, worktreePath);
      finalize(ctx.signal.aborted ? "cancelled" : "completed");
      return result;
    } catch (error) {
      finalize(ctx.signal.aborted ? "cancelled" : "failed");
      throw error;
    }
  }

  private async executeRunCore(
    ctx: RunExecutionContext,
    worktreeOverride: string | null,
  ): Promise<RunExecutionResult> {
    const { run, task, agent, signal, heartbeat, checkpoint, waitingHuman, resumeHuman, activity, consumeNudges } = ctx;
    const workspace = this.store.getWorkspace(task.workspaceId);
    if (!workspace) throw new Error("workspace not found");

    const settings = this.store.getLlmSettings();
    // t144：watchdog fallback 时 run.modelProfileId 覆盖成员默认模型。
    const profile = resolveModelProfile(settings, run.modelProfileId ?? agent.model);
    const provider = resolveProvider(settings, profile.providerId);
    const client = createLlmClientForModel(settings, profile);
    const model = profile.modelId;

    const registry = new ToolRegistry()
      .registerAll(createBuiltinTools())
      .registerAll(createMemoryTools(this.memory));
    // DESIGN §15.4：满血模式预算覆盖（仅提示/预算，不改权限门禁）。
    const fullThrottle = this.isFullThrottle(workspace.id, agent.id);
    const budget = fullThrottle ? fullThrottleBudget(profile) : null;
    const toolContext: ToolContext = {
      workspaceId: workspace.id,
      workspacePath: workspace.path,
      worktreePath: worktreeOverride ?? workspace.path,
      taskId: task.id,
      runId: run.id,
      agentId: agent.id,
      agentName: agent.name,
      store: this.store,
      signal,
      // DESIGN §15.2：权限是执行层硬门禁。
      permission: agent.permission,
      // t58 IF-05：auto_risk 高风险 → 人类审批 UI（renderer 弹窗，单次生效；Agent 无自行批准路径）。
      // t83 F5：等待审批期间 Run 进入 waiting_human，由内核 lease keeper 续租，避免 120s 超时被回收。
      requestApproval:
        agent.permission === "auto_risk"
          ? async (input) => {
              waitingHuman("risk_approval");
              activity("run.waiting_human", { reason: "risk_approval" });
              try {
                return await this.requestRiskApproval({
                  workspaceId: workspace.id,
                  taskId: task.id,
                  agentName: agent.name,
                  ...input,
                });
              } finally {
                resumeHuman();
                activity("run.resumed", { reason: "risk_approval" });
              }
            }
          : undefined,
    };

    const memoryContext = (() => {
      if (!this.memory.available) return null;
      try {
        return this.memory.buildContext({
          workspaceId: workspace.id,
          agentId: agent.id,
          taskId: task.id,
          maxTokens: 600,
        });
      } catch {
        return null;
      }
    })();
    const basePrompt = buildWorkerSystemPrompt(agent, task, workspace);
    const handoffResult = this.watchdog.getRunHandoff(workspace.id, run.id);
    const handoff =
      handoffResult.ok && handoffResult.value
        ? [
            "",
            "## HANDOFF (watchdog)",
            handoffResult.value.summary,
            `Next step: ${handoffResult.value.nextStep}`,
            handoffResult.value.files.length
              ? `Files: ${handoffResult.value.files.slice(0, 20).join(", ")}`
              : "",
            handoffResult.value.diffStat
              ? `Diff stat:\n${handoffResult.value.diffStat.slice(0, 2_000)}`
              : "",
            "Continue from the next step; verify before editing; do not repeat finished work.",
          ]
            .filter(Boolean)
            .join("\n")
        : "";
    const promptWithHandoff = handoff ? `${basePrompt}\n${handoff}` : basePrompt;
    const promptWithMemory = memoryContext?.text ? `${promptWithHandoff}\n\n${memoryContext.text}` : promptWithHandoff;
    const systemPrompt = fullThrottle ? withFullThrottle(promptWithMemory) : promptWithMemory;
    if (memoryContext) {
      this.store.appendEvent({
        aggregateType: "task",
        aggregateId: task.id,
        type: "memory.context_injected",
        actor: "system",
        payload: {
          workspaceId: workspace.id,
          agentId: agent.id,
          taskId: task.id,
          runId: run.id,
          hitCount: memoryContext.hits.length,
          usedTokens: memoryContext.usedTokens,
          omitted: memoryContext.omitted,
          truncated: memoryContext.truncated,
        },
      });
    }

    const emit = (type: string, payload: unknown) => {
      if (
        type === "run.step" ||
        type === "assistant.message" ||
        type === "tool.call" ||
        type === "tool.result" ||
        type === "usage"
      ) {
        this.store.appendEvent({
          aggregateType: "task",
          aggregateId: task.id,
          type,
          actor: `agent:${agent.name}`,
          payload: limitPayload(payload),
        });
        activity(type, payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {});
        if (type === "run.step") {
          const step =
            payload && typeof payload === "object" && "step" in payload
              ? Number((payload as { step?: unknown }).step)
              : 0;
          heartbeat({ steps: step });
          checkpoint({ step });
        }
        if (type === "usage" && payload && typeof payload === "object") {
          const usage = payload as { inputTokens?: unknown; outputTokens?: unknown; step?: unknown };
          heartbeat({
            tokenIn: Number(usage.inputTokens ?? 0),
            tokenOut: Number(usage.outputTokens ?? 0),
            steps: Number(usage.step ?? 0),
          });
        }
      }
    };

    const result = await (async () => {
      // 独立心跳：长模型调用期间也保持租约；waiting_human 由内核 watchdog keeper 续租。
      const heartbeatTimer = setInterval(() => heartbeat(), 15_000);
      (heartbeatTimer as unknown as { unref?: () => void }).unref?.();
      try {
        return await runAgentLoop({
          client,
          model,
          maxSteps: budget ? 30 * budget.maxStepsFactor : undefined,
          maxOutputTokens: budget?.maxOutputTokens ?? profile.maxOutputTokens,
          reasoningEffort:
            budget?.reasoningEffort ??
            (profile.thinkingEnabled ? profile.thinkingEffort : undefined),
          thinkingEnabled: profile.thinkingEnabled,
          thinkingStyle: thinkingStyleFor(provider, profile.modelId),
          systemPrompt,
          userMessage: `Start now. Task id: ${task.id}\nTitle: ${task.title}`,
          tools: registry,
          toolContext,
          signal,
          onEvent: emit,
          consumeNudges,
        });
      } finally {
        clearInterval(heartbeatTimer);
      }
    })();

    // task.complete 已写入带 changes/files/tests/openQuestions 的结构化摘要时，
    // 不能被这次 Run 收尾的空摘要覆盖（getSummaryForTask 取最新一条）。
    if (!this.store.getSummaryForRun(run.id)) {
      this.store.saveSummary({
        taskId: task.id,
        runId: run.id,
        goal: task.title,
        changes: [],
        files: [],
        tests: [],
        decisions: [],
        risks: [],
        openQuestions: [],
      });
    }

    return {
      summary: result.text || "任务完成。",
      tokenIn: result.usage.inputTokens,
      tokenOut: result.usage.outputTokens,
      steps: result.steps,
    };
  }

  getTaskTrace(taskId: string): EventRecord[] {
    return this.store.listEventsForTask(taskId, 2000);
  }

  sendMessage(input: SendMessageInput): MailboxMessage {
    return this.store.addMessage(input);
  }

  postBoard(input: PostBoardInput): BoardEntry {
    return this.store.postBoard(input);
  }

  listPolls(workspaceId: string, status?: PollStatus): Poll[] {
    if (!this.store.getWorkspace(workspaceId)) throw new Error(`workspace not found: ${workspaceId}`);
    return this.store.listPolls(workspaceId, status).map((poll) => this.sanitizePoll(poll));
  }

  getPoll(workspaceId: string, pollId: string): Poll {
    this.requirePollWorkspace(workspaceId, pollId);
    return this.sanitizePoll(this.store.getPoll(pollId) as Poll);
  }

  createPoll(input: CreatePollRequest): Poll {
    // 主进程可信身份：渲染层不能指定 createdBy。
    const poll = this.store.createPoll({ ...input, createdBy: "user" });
    return this.getPoll(poll.workspaceId, poll.id);
  }

  castPoll(workspaceId: string, input: CastPollRequest): Poll {
    const poll = this.getPoll(workspaceId, input.pollId);
    const voterId = input.voterType === "human" ? "user" : input.voterId?.trim();
    if (!voterId) throw new PollError("POLL_INVALID_INPUT", "agent voterId required");
    const updated = this.store.castPoll({
      pollId: poll.id,
      voterId,
      voterType: input.voterType,
      selections: input.selections,
    });
    return this.sanitizePoll(updated);
  }

  closePoll(workspaceId: string, input: ClosePollRequest): Poll {
    const poll = this.getPoll(workspaceId, input.pollId);
    if (poll.createdBy !== "user") {
      throw new PollError("POLL_FORBIDDEN", "only local creator can close poll");
    }
    // 主进程可信身份：渲染层不能指定 actor；decision 走 MemoryStore 写完整列/domain/FTS。
    const closed = this.store.closePoll(
      { pollId: poll.id, actor: "user", reason: input.reason },
      {
        boardWriter: (entry) => {
          const result = this.memory.postBoard({
            workspaceId: entry.workspaceId,
            board: entry.board,
            kind: entry.kind,
            content: entry.content,
            refs: entry.refs,
            confidence: entry.confidence,
          });
          if (!result.ok) {
            throw new Error(`${result.error.code}: ${result.error.message}`);
          }
          return result.value;
        },
      },
    );
    return this.sanitizePoll(closed);
  }

  private requirePollWorkspace(workspaceId: string, pollId: string): Poll {
    const poll = this.store.getPoll(pollId);
    if (!poll || poll.workspaceId !== workspaceId) {
      throw new PollError("POLL_NOT_FOUND", "poll not found in workspace");
    }
    return poll;
  }

  private sanitizePoll(poll: Poll, viewerId = "user"): Poll {
    if (!poll.anonymous) return poll;
    return {
      ...poll,
      ballots: poll.ballots.filter((ballot) => ballot.voterId === viewerId),
    };
  }

  getSettings(): LlmSettingsInfo {
    return this.store.getLlmSettings();
  }

  saveSettings(settings: LlmSettings): LlmSettingsInfo {
    this.store.saveLlmSettings(settings);
    return this.store.getLlmSettings();
  }

  async listModels(settings: LlmSettings, providerId?: string): Promise<ModelListResult> {
    const provider = resolveProvider(settings, providerId);
    const { source } = resolveApiKey(provider);
    try {
      const models = await fetchModelListForProvider(provider);
      return { models, source, providerId: provider.id };
    } catch (error) {
      return {
        models: [],
        source,
        providerId: provider.id,
        error: safeErrorSummary(error),
      };
    }
  }

  async summarizeWorkspace(workspaceId: string): Promise<string> {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
    const entries = await fs.readdir(workspace.path, { withFileTypes: true }).catch(() => []);
    const top = entries
      .filter((entry) => !entry.name.startsWith(".") && entry.name !== "node_modules")
      .slice(0, 40)
      .map((entry) => `${entry.isDirectory() ? "[dir]" : "[file]"} ${entry.name}`);

    const parts = [`Workspace: ${workspace.name}`, `Path: ${workspace.path}`, `Top level:\n${top.join("\n")}`];
    for (const name of ["README.md", "readme.md", "package.json", "pyproject.toml", "go.mod"]) {
      try {
        const raw = await fs.readFile(path.join(workspace.path, name), "utf8");
        parts.push(`${name} (first 1200 chars):\n${raw.slice(0, 1200)}`);
      } catch {
        // ignore missing files
      }
    }
    const overview = parts.join("\n\n").slice(0, 6000);
    this.store.updateWorkspaceOverview(workspaceId, overview);
    this.store.appendEvent({
      aggregateType: "workspace",
      aggregateId: workspaceId,
      type: "workspace.overview",
      actor: "Router",
      payload: { length: overview.length },
    });
    return overview;
  }
}
