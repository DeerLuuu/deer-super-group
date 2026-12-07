import { describe, expect, it } from "vitest";
import { Store } from "../store.js";
import { rebuildProjections } from "./projections.js";

describe("task status projection replay", () => {
  it("keeps Plan priority through replay via the task.created snapshot", () => {
    const store = new Store(":memory:");
    try {
      const workspace = store.createWorkspace("projection-priority", ".");
      const task = store.createTask({
        workspaceId: workspace.id,
        title: "priority replay",
        description: "",
        acceptance: [],
        priority: 87,
      });
      expect(task.priority).toBe(87);
      rebuildProjections(store);
      expect(store.getTask(task.id)?.priority).toBe(87);
    } finally {
      store.close();
    }
  });

  it("restores summary/endedAt fields from task.status_changed patch", () => {
    const store = new Store(":memory:");
    try {
      const workspace = store.createWorkspace("projection", ".");
      const task = store.createTask({
        workspaceId: workspace.id,
        title: "replay summary",
        description: "",
        acceptance: [],
      });
      const endedAt = "2026-01-01T00:00:00.000Z";
      store.updateTask(task.id, {
        status: "done",
        summary: "structured summary survives replay",
        endedAt,
      });

      rebuildProjections(store);

      const rebuilt = store.getTask(task.id);
      expect(rebuilt?.status).toBe("done");
      expect(rebuilt?.summary).toBe("structured summary survives replay");
      expect(rebuilt?.endedAt).toBe(endedAt);
    } finally {
      store.close();
    }
  });
});
