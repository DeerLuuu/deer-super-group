import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "./store.js";
import { createBuiltinTools, type ToolContext } from "./tools.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "deer-agent-memory-"));
  const store = new Store(path.join(dir, "deer.db"));
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const workspace = store.createWorkspace("memory", dir);
  const alice = store.createAgent({
    workspaceId: workspace.id,
    name: "Alice",
    role: "engineer",
    systemPrompt: "",
    persona: "",
    agentsMd: "",
    model: null,
  });
  const bob = store.createAgent({
    workspaceId: workspace.id,
    name: "Bob",
    role: "reviewer",
    systemPrompt: "",
    persona: "",
    agentsMd: "",
    model: null,
  });
  return { dir, store, workspace, alice, bob };
}

function toolContext(
  store: Store,
  workspaceId: string,
  agentId: string,
  agentName: string,
  overrides: Partial<ToolContext> = {},
): ToolContext {
  return {
    workspaceId,
    workspacePath: ".",
    worktreePath: ".",
    taskId: null,
    runId: null,
    agentId,
    agentName,
    store,
    permission: "full_access",
    ...overrides,
  } as unknown as ToolContext;
}

describe("agent-scoped memory tools", () => {
  it("memo.search only returns the calling agent's private memos", async () => {
    const { store, workspace, alice, bob } = setup();
    store.addMemo({
      workspaceId: workspace.id,
      agentId: alice.id,
      kind: "lesson",
      content: "alice-private-lesson",
      tags: [],
    });
    store.addMemo({
      workspaceId: workspace.id,
      agentId: bob.id,
      kind: "failure",
      content: "bob-private-failure",
      tags: [],
    });
    // 无 agent 过滤的底层查询仍可读全 workspace（上下文/治理用）。
    expect(store.searchMemos(workspace.id, "private", 20).map((memo) => memo.content).sort()).toEqual([
      "alice-private-lesson",
      "bob-private-failure",
    ]);
    expect(
      store.searchMemos(workspace.id, "private", 20, alice.id).map((memo) => memo.content),
    ).toEqual(["alice-private-lesson"]);

    const tool = createBuiltinTools().find((item) => item.name === "memo.search");
    expect(tool).toBeTruthy();
    const result = (await tool!.execute(
      { query: "private" },
      toolContext(store, workspace.id, alice.id, alice.name),
    )) as Array<{ content: string }>;
    expect(result.map((memo) => memo.content)).toEqual(["alice-private-lesson"]);
  });

  it("task.complete routes to review when kernel.reviewPolicy=required", async () => {
    const { store, workspace, alice } = setup();
    store.setSetting("kernel.reviewPolicy", "required");
    const task = store.createTask({
      workspaceId: workspace.id,
      title: "needs review",
      description: "",
      acceptance: [],
      ownerId: alice.id,
    });
    const tool = createBuiltinTools().find((item) => item.name === "task.complete");
    expect(tool).toBeTruthy();
    await tool!.execute(
      { summary: "done but needs review" },
      toolContext(store, workspace.id, alice.id, alice.name, {
        taskId: task.id,
        runId: "run_review",
      }),
    );
    expect(store.getTask(task.id)?.status).toBe("review");
    const events = store.listEvents({ aggregateId: task.id });
    expect(events.some((event) => event.type === "task.review_requested")).toBe(true);

    store.setSetting("kernel.reviewPolicy", "auto");
    const second = store.createTask({
      workspaceId: workspace.id,
      title: "auto done",
      description: "",
      acceptance: [],
      ownerId: alice.id,
    });
    await tool!.execute(
      { summary: "auto complete" },
      toolContext(store, workspace.id, alice.id, alice.name, {
        taskId: second.id,
        runId: "run_auto",
      }),
    );
    expect(store.getTask(second.id)?.status).toBe("done");
  });

  it("board.post ignores agent-supplied pinned so pin stays human-only", async () => {
    const { store, workspace, alice } = setup();
    const tool = createBuiltinTools().find((item) => item.name === "board.post");
    expect(tool).toBeTruthy();
    await tool!.execute(
      { board: "general", kind: "fact", content: "agent tried to pin", pinned: true },
      toolContext(store, workspace.id, alice.id, alice.name),
    );
    const entries = store.listBoard(workspace.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.pinned).toBe(false);
  });
});
