import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readState, repositoryIdentity, stateMatches, writeStateAtomic } from "../src/state.ts";
import type { SdkEvent } from "../src/types.ts";
import {
  changedFiles,
  cleanupWorkspace,
  commitCandidate,
  createWorkspace,
  readTreeSha,
  trackedFilesAtHead,
  type Workspace,
} from "../src/workspace.ts";

const event: SdkEvent = {
  event_id: "e1",
  release: "rel-1",
  tags: { route: "/api/search" },
  exception: { values: [{ type: "Error", value: "boom", stacktrace: { frames: [] } }] },
};

const workspaces: Workspace[] = [];
const tempDirs: string[] = [];

async function makeWorkspace(ref?: string): Promise<Workspace> {
  const workspace = await createWorkspace(
    {
      files: {
        "src/a.ts": "export const a = 1;\n",
        "public/api.js": "export const searchUrl = () => '/api/search';\n",
        "tests/existing.test.ts": "// existing\n",
      },
      ...(ref ? { ref } : {}),
    },
    event,
  );
  workspaces.push(workspace);
  return workspace;
}

afterEach(async () => {
  for (const workspace of workspaces.splice(0)) await cleanupWorkspace(workspace);
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("files workspace", () => {
  it("detects ref mismatch only when ref is provided", async () => {
    const matching = await makeWorkspace("rel-1");
    expect(matching.sourceRefMismatch).toBe(false);
    expect(matching.baseSha).toMatch(/^[0-9a-f]{40}$/);
    const mismatch = await makeWorkspace("other");
    expect(mismatch.sourceRefMismatch).toBe(true);
    const withoutRef = await makeWorkspace();
    expect(withoutRef.sourceRefMismatch).toBe(false);
  });

  it("tracks changed files, commits a deterministic tree and reads tracked blobs", async () => {
    const workspace = await makeWorkspace();
    const clean = await changedFiles(workspace);
    expect(clean).toEqual({});

    const { writeFile, mkdir } = await import("node:fs/promises");
    await writeFile(path.join(workspace.root, "src", "a.ts"), "export const a = 2;\n", "utf8");
    await mkdir(path.join(workspace.root, "tests"), { recursive: true });
    await writeFile(path.join(workspace.root, "tests", "regression.test.ts"), "// test\n", "utf8");
    const changed = await changedFiles(workspace);
    expect(changed).toEqual({
      "src/a.ts": "export const a = 2;\n",
      "tests/regression.test.ts": "// test\n",
    });

    const commit = await commitCandidate(workspace, "Repair incident test");
    expect(commit.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(commit.treeSha).toMatch(/^[0-9a-f]{40}$/);
    expect(commit.patch).toContain("export const a = 2;");
    expect(await readTreeSha(workspace, commit.commitSha)).toBe(commit.treeSha);

    const tracked = await trackedFilesAtHead(workspace, commit.commitSha);
    expect(tracked.map((file) => file.path).sort()).toEqual([
      "public/api.js",
      "src/a.ts",
      "tests/existing.test.ts",
      "tests/regression.test.ts",
    ]);
    const api = tracked.find((file) => file.path === "src/a.ts");
    expect(api?.content.toString("utf8")).toBe("export const a = 2;\n");
    expect(api?.mode).toBe("100644");
  });
});

describe("workflow state", () => {
  it("writes atomically with a publication whitelist and matches identity", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "incident-state-"));
    tempDirs.push(dir);
    const statePath = path.join(dir, "nested", "state.json");
    expect(await readState(statePath)).toBeNull();
    await writeStateAtomic(statePath, {
      schemaVersion: 1,
      repository: "Owner/Repo",
      incidentKey: "key1",
      release: "rel-1",
      stage: "repair",
      baseSha: "abc",
      updatedAt: "2026-01-01T00:00:00.000Z",
      publication: {
        issueNumber: 1,
        prNumber: 2,
        commitSha: "sha",
        token: "secret",
        extra: "drop",
      } as never,
      secret: "must-not-persist",
    } as never);
    const raw = await readFile(statePath, "utf8");
    expect(raw).not.toContain("secret");
    expect(raw).not.toContain("must-not-persist");
    expect(raw).not.toContain("drop");
    const state = await readState(statePath);
    expect(state?.repository).toBe("Owner/Repo");
    expect(state?.publication).toEqual({ issueNumber: 1, prNumber: 2, commitSha: "sha" });
    expect(stateMatches(state!, { repository: "owner/repo", incidentKey: "key1", release: "rel-1" })).toBe(true);
    expect(stateMatches(state!, { repository: "owner/repo", incidentKey: "key2", release: "rel-1" })).toBe(false);
    expect(stateMatches(state!, { repository: "owner/repo", incidentKey: "key1", release: "rel-2" })).toBe(false);
    expect(await readdir(path.dirname(statePath))).toEqual(["state.json"]);
    expect(repositoryIdentity({ url: "https://example.test/repo.git" }, { repository: "Owner/Repo" })).toBe("owner/repo");
    expect(repositoryIdentity({ url: "https://example.test/repo.git" })).toBe("https://example.test/repo.git");
  });

  it("rejects malformed state files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "incident-state-"));
    tempDirs.push(dir);
    const statePath = path.join(dir, "state.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(statePath, "{broken", "utf8");
    await expect(readState(statePath)).rejects.toThrow();
    await writeFile(statePath, "[]", "utf8");
    await expect(readState(statePath)).rejects.toThrow();
  });
});
