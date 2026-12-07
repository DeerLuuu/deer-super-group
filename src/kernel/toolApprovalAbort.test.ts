import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "./store.js";
import {
  createBuiltinTools,
  ToolRegistry,
  type RiskApprovalOutcome,
  type ToolContext,
} from "./tools.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), "deer-approval-abort-"));
  const store = new Store(":memory:");
  cleanups.push(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const controller = new AbortController();
  let resolveApproval: ((value: RiskApprovalOutcome) => void) | null = null;
  let approvalRequested = false;
  const ctx: ToolContext = {
    workspaceId: "ws_abort",
    workspacePath: root,
    worktreePath: root,
    taskId: "task_abort",
    runId: "run_abort",
    agentId: "agent_abort",
    agentName: "Abort",
    store,
    permission: "auto_risk",
    signal: controller.signal,
    requestApproval: () => {
      approvalRequested = true;
      return new Promise<RiskApprovalOutcome>((resolve) => {
        resolveApproval = resolve;
      });
    },
  };
  return {
    root,
    store,
    controller,
    ctx,
    approvalRequested: () => approvalRequested,
    approveLate: () => resolveApproval?.({ approved: true, outcome: "approved" }),
  };
}

describe("high-risk approval cancellation", () => {
  it("does not execute an approved tool after the run/session is aborted", async () => {
    const { root, store, controller, ctx, approvalRequested, approveLate } = setup();
    const registry = new ToolRegistry().registerAll(createBuiltinTools());
    const pending = registry.execute(
      "shell.run",
      { command: `node -e "require('fs').writeFileSync('after-cancel.txt','x')"` },
      ctx,
    );
    // 等工具进入 human_confirm，确保 requestApproval 已被调用。
    for (let index = 0; index < 50 && !approvalRequested(); index += 1) {
      await Promise.resolve();
    }
    expect(approvalRequested()).toBe(true);
    controller.abort();
    // 迟到的“批准”必须被忽略。
    approveLate();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.error).toContain("aborted");
    expect(existsSync(path.join(root, "after-cancel.txt"))).toBe(false);
    const events = store.listEvents({ aggregateId: "task_abort" });
    expect(events.some((event) => event.type === "tool.denied")).toBe(true);
    const decision = events.find((event) => event.type === "permission.risk_vote");
    expect(decision?.payload).toMatchObject({ decision: "cancelled" });
  });

  it("blocks every tool immediately when the signal is already aborted", async () => {
    const { root, controller, ctx } = setup();
    controller.abort();
    const registry = new ToolRegistry().registerAll(createBuiltinTools());
    const result = await registry.execute(
      "fs.write",
      { path: "pre-aborted.txt", content: "no" },
      ctx,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("aborted");
    expect(existsSync(path.join(root, "pre-aborted.txt"))).toBe(false);
  });
});
