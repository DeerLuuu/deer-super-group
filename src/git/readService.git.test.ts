import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitExec } from "./gitExec.js";
import { detectRepo, ensureHooksDir, runtimeHooksPath } from "./repo.js";
import { GitReadService } from "./readService.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows may keep a short handle.
    }
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

describe("GitReadService with a real repository", () => {
  it("serves repo, graph, refs, status, commit and diff without writing", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "git-read-"));
    dirs.push(dir);
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.email", "read@example.com"]);
    git(dir, ["config", "user.name", "Read"]);
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    git(dir, ["add", "a.txt"]);
    git(dir, ["commit", "-m", "first"]);
    git(dir, ["tag", "v1"]);
    git(dir, ["checkout", "-b", "feature"]);
    writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
    git(dir, ["add", "a.txt"]);
    git(dir, ["commit", "-m", "second"]);
    writeFileSync(path.join(dir, "working.txt"), "work\n");

    const repo = await detectRepo(dir);
    expect(repo.ok).toBe(true);
    ensureHooksDir(repo);
    const hooks = runtimeHooksPath(repo);
    expect(hooks).toBeTruthy();
    const reader = new GitReadService(repo as never, new GitExec(hooks!));

    const info = await reader.repoInfo();
    expect(info.ok).toBe(true);
    if (!info.ok) return;
    const infoValue = info.value!;
    expect(infoValue.branch).toBe("feature");
    expect(infoValue.headSha).toHaveLength(40);
    // feature 比 main 多 1 个提交，且没有落后：ahead/behind 必须用对称差计算。
    expect(infoValue.ahead).toBe(1);
    expect(infoValue.behind).toBe(0);

    const refs = await reader.refs();
    expect(refs.ok).toBe(true);
    if (refs.ok) {
      const refsValue = refs.value!;
      expect(refsValue.refs.some((ref) => ref.name === "feature")).toBe(true);
      expect(refsValue.refs.some((ref) => ref.name === "v1" && ref.kind === "tag")).toBe(true);
      expect(refsValue.worktrees.length).toBeGreaterThan(0);
      expect(refsValue.worktrees[0].path).toBeTruthy();
    }

    const graph = await reader.graph({ limit: 20, offset: 0 });
    expect(graph.ok).toBe(true);
    if (graph.ok) {
      const graphValue = graph.value!;
      expect(graphValue.commits[0].sha).toBe(infoValue.headSha);
      expect(graphValue.commits.some((commit) => commit.subject === "first")).toBe(true);
      expect(graphValue.layout.laneCount).toBeGreaterThan(0);
    }

    const status = await reader.status();
    expect(status.ok).toBe(true);
    if (status.ok) expect(status.value!.untracked.some((file) => file.path === "working.txt")).toBe(true);

    const detail = await reader.commit(infoValue.headSha!);
    expect(detail.ok).toBe(true);
    if (detail.ok) {
      const detailValue = detail.value!;
      expect(detailValue.changedFiles.some((file) => file.path === "a.txt")).toBe(true);
      expect(detailValue.diff.files.length).toBeGreaterThan(0);
    }

    const diff = await reader.diff({ scope: "commit", sha: infoValue.headSha! });
    expect(diff.ok).toBe(true);
    if (diff.ok) expect(diff.value!.files[0].hunks.length).toBeGreaterThan(0);
  }, 30_000);

  it("lists a staged-and-modified file in both staged and unstaged sections", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "git-mm-status-"));
    dirs.push(dir);
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.email", "read@example.com"]);
    git(dir, ["config", "user.name", "Read"]);
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    git(dir, ["add", "a.txt"]);
    git(dir, ["commit", "-m", "first"]);
    writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
    git(dir, ["add", "a.txt"]);
    // 已暂存后又改一次 → porcelain 为 MM。
    writeFileSync(path.join(dir, "a.txt"), "one\ntwo\nthree\n");

    const repo = await detectRepo(dir);
    expect(repo.ok).toBe(true);
    ensureHooksDir(repo);
    const reader = new GitReadService(repo as never, new GitExec(runtimeHooksPath(repo)!));
    const status = await reader.status();
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect(status.value!.staged.map((file) => file.path)).toContain("a.txt");
      expect(status.value!.unstaged.map((file) => file.path)).toContain("a.txt");
    }
  }, 30_000);

  it("keeps non-ASCII diff paths readable instead of reporting unknown", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "git-unicode-diff-"));
    dirs.push(dir);
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.email", "read@example.com"]);
    git(dir, ["config", "user.name", "Read"]);
    const unicodeFile = "规则.md";
    writeFileSync(path.join(dir, unicodeFile), "一\n");
    git(dir, ["add", unicodeFile]);
    git(dir, ["commit", "-m", "unicode"]);
    writeFileSync(path.join(dir, unicodeFile), "一\n二\n");

    const repo = await detectRepo(dir);
    expect(repo.ok).toBe(true);
    ensureHooksDir(repo);
    const reader = new GitReadService(repo as never, new GitExec(runtimeHooksPath(repo)!));
    const diff = await reader.diff({ scope: "working" });
    expect(diff.ok).toBe(true);
    if (diff.ok) {
      expect(diff.value!.files.map((file) => file.path)).toContain(unicodeFile);
      expect(diff.value!.files.map((file) => file.path)).not.toContain("unknown");
    }
  }, 30_000);

  it("reports zero ahead/behind when the branch is synced with the base branch", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "git-ahead-behind-"));
    dirs.push(dir);
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.email", "read@example.com"]);
    git(dir, ["config", "user.name", "Read"]);
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    git(dir, ["add", "a.txt"]);
    git(dir, ["commit", "-m", "first"]);

    const repo = await detectRepo(dir);
    expect(repo.ok).toBe(true);
    ensureHooksDir(repo);
    const reader = new GitReadService(repo as never, new GitExec(runtimeHooksPath(repo)!));

    git(dir, ["checkout", "-b", "feature"]);
    writeFileSync(path.join(dir, "b.txt"), "two\n");
    git(dir, ["add", "b.txt"]);
    git(dir, ["commit", "-m", "second"]);
    const diverged = await reader.repoInfo();
    expect(diverged.ok && diverged.value!.ahead).toBe(1);
    expect(diverged.ok && diverged.value!.behind).toBe(0);

    // 回到已同步的 main：旧实现会显示 ↑2（HEAD 全部提交），behind 恒 0。
    git(dir, ["checkout", "main"]);
    const synced = await reader.repoInfo();
    expect(synced.ok).toBe(true);
    if (synced.ok) {
      expect(synced.value!.ahead).toBe(0);
      expect(synced.value!.behind).toBe(0);
    }
  }, 30_000);
});
