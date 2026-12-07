import type { Store } from "../kernel/store.js";
import type { ReviewDiffProvider } from "./diff.js";
import type { ReviewThread } from "./types.js";
import { ReviewStore } from "./store.js";
import type { ReviewTarget } from "./types.js";

export interface ReanchorResult {
  result: "moved" | "outdated" | "unchanged";
  line?: number;
  reason?: string;
}

export function matchThread(
  thread: Pick<ReviewThread, "lineStart" | "lineEnd" | "contextBefore" | "contextAfter">,
  oldLines: string[],
  newLines: string[],
): ReanchorResult {
  if (thread.lineStart < 1 || thread.lineStart > oldLines.length) return { result: "outdated", reason: "old_line_missing" };
  const oldLine = oldLines[thread.lineStart - 1];
  const before = thread.contextBefore.length
    ? thread.contextBefore
    : oldLines.slice(Math.max(0, thread.lineStart - 4), thread.lineStart - 1);
  const after = thread.contextAfter.length
    ? thread.contextAfter
    : oldLines.slice(thread.lineStart, thread.lineStart + 3);
  const candidates: number[] = [];
  for (let index = 0; index < newLines.length; index += 1) {
    if (newLines[index] !== oldLine) continue;
    const beforeOk = before.every((line, offset) => newLines[index - before.length + offset] === line);
    const afterOk = after.every((line, offset) => newLines[index + 1 + offset] === line);
    if (beforeOk && afterOk) candidates.push(index + 1);
  }
  if (candidates.length === 1) return { result: "moved", line: candidates[0] };
  if (candidates.length > 1) return { result: "outdated", reason: "ambiguous_context" };
  return { result: "outdated", reason: "line_changed" };
}

export async function reanchorTargets(input: {
  store: Store;
  reviewStore: ReviewStore;
  diffs: ReviewDiffProvider;
  workspaceId: string;
  oldTarget: ReviewTarget;
  newTarget: ReviewTarget;
}): Promise<void> {
  const { reviewStore, diffs } = input;
  const threads = reviewStore.listThreads(input.oldTarget.id);
  if (threads.length === 0) return;
  const renames = await diffs.nameStatus(input.workspaceId, input.oldTarget.headSha, input.newTarget.headSha).catch(() => new Map<string, string>());
  for (const thread of threads) {
    const mapped = renames.get(thread.filePath) ?? renames.get(thread.oldPath ?? "");
    let mappedPath = mapped ? mapped.split("\0")[0] : thread.filePath;
    const status = mapped ? mapped.split("\0")[1] : "M";
    if (!mapped) {
      // Git may not emit rename metadata in --name-status depending on config;
      // fall back to the patch's explicit rename headers.
      const patch = await diffs
        .diffBetween(input.workspaceId, input.oldTarget.headSha, input.newTarget.headSha, thread.filePath)
        .catch(() => "");
      const lines = patch.split(/\r?\n/);
      const renameAt = lines.findIndex((line) => line === `rename from ${thread.filePath}`);
      const renameTo = renameAt >= 0 ? lines[renameAt + 1] : null;
      if (renameTo?.startsWith("rename to ")) mappedPath = renameTo.slice("rename to ".length);
    }
    if (status === "D") {
      markOutdated(reviewStore, thread, "file_deleted", input.newTarget, mappedPath);
      continue;
    }
    const oldBlob = await diffs.readBlob(input.workspaceId, input.oldTarget.headSha, thread.filePath);
    const newBlob = await diffs.readBlob(input.workspaceId, input.newTarget.headSha, mappedPath);
    if (oldBlob == null || newBlob == null || oldBlob.includes("\0") || newBlob.includes("\0")) {
      markOutdated(reviewStore, thread, "binary_or_deleted", input.newTarget, mappedPath);
      continue;
    }
    if (oldBlob.length > 1024 * 1024 || newBlob.length > 1024 * 1024) {
      markOutdated(reviewStore, thread, "too_large", input.newTarget, mappedPath);
      continue;
    }
    const result = matchThread(thread, oldBlob.split(/\r?\n/), newBlob.split(/\r?\n/));
    if (result.result === "moved" && result.line) {
      reviewStore.store.db
        .prepare(
          `UPDATE review_threads
           SET target_id = ?, anchor_head_sha = ?, file_path = ?, old_path = ?, line_start = ?, line_end = ?, reanchored_at = ?
           WHERE id = ?`,
        )
        .run(
          input.newTarget.id,
          input.newTarget.headSha,
          mappedPath,
          thread.filePath,
          result.line,
          result.line,
          new Date().toISOString(),
          thread.id,
        );
      reviewStore.store.db
        .prepare(
          `INSERT INTO review_reanchor_log(id, thread_id, from_head_sha, to_head_sha, from_line, to_line, result, reason, created_at)
           VALUES (?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          `reanchor_${Date.now()}_${Math.random().toString(16).slice(2)}`,
          thread.id,
          input.oldTarget.headSha,
          input.newTarget.headSha,
          thread.lineStart,
          result.line,
          "moved",
          "unique_context",
          new Date().toISOString(),
        );
    } else {
      markOutdated(reviewStore, thread, result.reason ?? "not_found", input.newTarget, mappedPath);
    }
  }
}

function markOutdated(
  reviewStore: ReviewStore,
  thread: ReviewThread,
  reason: string,
  newTarget: ReviewTarget,
  mappedPath?: string,
): void {
  // 已解决的评论不是 blocker，也不应因为换 head 被重新标成 outdated。
  if (thread.status === "resolved") return;
  const now = new Date().toISOString();
  // 必须把 thread 迁到新 target：否则它在新 target 的列表里不可见、
  // 不计入 blocker，reopen/resolve 也会因 target 不匹配而 NOT_FOUND。
  reviewStore.store.db
    .prepare(
      `UPDATE review_threads
       SET target_id = ?, anchor_head_sha = ?, file_path = COALESCE(?, file_path),
           status = 'outdated', outdated_reason = ?, reanchored_at = ?
       WHERE id = ?`,
    )
    .run(
      newTarget.id,
      newTarget.headSha,
      mappedPath ?? null,
      reason,
      now,
      thread.id,
    );
  reviewStore.store.db
    .prepare(
      `INSERT INTO review_reanchor_log(id, thread_id, from_head_sha, to_head_sha, from_line, to_line, result, reason, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      `reanchor_${Date.now()}_${Math.random().toString(16).slice(2)}`,
      thread.id,
      thread.anchorHeadSha,
      newTarget.headSha,
      thread.lineStart,
      null,
      "outdated",
      reason,
      now,
    );
}
