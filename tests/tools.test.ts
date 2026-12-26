import { afterEach, describe, expect, it } from "vitest";
import { ToolRuntime, toolsOperation } from "../src/tools.ts";
import { normalizeConfig, type SdkEvent } from "../src/types.ts";
import { cleanupWorkspace, createWorkspace, DomainError, type Workspace } from "../src/workspace.ts";

const event: SdkEvent = {
  event_id: "e1",
  timestamp: 1793000000,
  release: "rel-1",
  environment: "lab",
  tags: { route: "/api/search" },
  exception: {
    values: [
      {
        type: "Error",
        value: "boom",
        stacktrace: {
          frames: [
            { filename: "/app/src/server.ts", function: "handle", in_app: true },
            { filename: "/app/src/search.ts", function: "searchProducts", in_app: true },
          ],
        },
      },
    ],
  },
};

const files: Record<string, string> = {
  "src/a.ts": "one\ntwo\nthree\n",
  "src/telemetry.ts": "export const telemetry = true;\n",
  "public/api.js": "export const searchUrl = (term) => `/api/search?query=${encodeURIComponent(term)}`;\n",
  "README.md": "# app\n",
  "package.json": "{\"name\":\"app\"}\n",
  "tests/existing.test.ts": "import { it } from 'vitest'; it('works', () => {});\n",
};

let workspaces: Workspace[] = [];

async function makeWorkspace(): Promise<Workspace> {
  const workspace = await createWorkspace({ files }, event);
  workspaces.push(workspace);
  return workspace;
}

afterEach(async () => {
  for (const workspace of workspaces) await cleanupWorkspace(workspace);
  workspaces = [];
});

describe("tool runtime", () => {
  it("reads the event, lists sorted readable files and reads line ranges", async () => {
    const workspace = await makeWorkspace();
    const runtime = new ToolRuntime({
      workspace,
      event,
      config: normalizeConfig({}),
      stage: "investigate",
    });
    const eventResult = await runtime.execute({ name: "read_event", arguments: {} });
    expect(eventResult.ok).toBe(true);
    expect(eventResult.evidence?.[0].id).toBe("event:e1");
    expect(eventResult.evidence?.[0].kind).toBe("event");

    const listResult = await runtime.execute({ name: "list_files", arguments: {} });
    expect(listResult.ok).toBe(true);
    expect(listResult.data).toEqual([
      "README.md",
      "package.json",
      "public/api.js",
      "src/a.ts",
      "src/telemetry.ts",
      "tests/existing.test.ts",
    ]);

    const readResult = await runtime.execute({ name: "read_file", arguments: { path: "src/a.ts" } });
    expect(readResult.ok).toBe(true);
    expect(readResult.data).toEqual({ path: "src/a.ts", from: 1, lines: ["one", "two", "three", ""] });
    const id = readResult.evidence?.[0].id ?? "";
    expect(id).toMatch(/^source:src\/a\.ts:1-80:[0-9a-f]{12}$/);
    expect(readResult.evidence?.[0].value).toEqual(readResult.data);

    const again = await new ToolRuntime({
      workspace,
      event,
      config: normalizeConfig({}),
      stage: "investigate",
    }).execute({ name: "read_file", arguments: { path: "src/a.ts" } });
    expect(again.evidence?.[0].id).toBe(id);

    const ranged = await runtime.execute({
      name: "read_file",
      arguments: { path: "src/a.ts", from: 2, to: 2 },
    });
    expect(ranged.ok).toBe(true);
    expect(ranged.data).toEqual({ path: "src/a.ts", from: 2, lines: ["two"] });
    expect(ranged.evidence?.[0].id).toMatch(/^source:src\/a\.ts:2-2:[0-9a-f]{12}$/);
  });

  it("enforces line, file, path, output and stage restrictions", async () => {
    const largeText = "x".repeat(128001);
    const workspace = await createWorkspace({ files: { ...files, "src/large.ts": largeText } }, event);
    workspaces.push(workspace);
    const runtime = new ToolRuntime({
      workspace,
      event,
      config: normalizeConfig({ outputBytes: 120 }),
      stage: "investigate",
    });

    const lineLimit = await runtime.execute({
      name: "read_file",
      arguments: { path: "src/a.ts", from: 1, to: 81 },
    });
    expect(lineLimit).toEqual({ ok: false, error: "LINE_LIMIT" });

    const fileLimit = await runtime.execute({ name: "read_file", arguments: { path: "src/large.ts" } });
    expect(fileLimit).toEqual({ ok: false, error: "FILE_LIMIT" });

    for (const deniedPath of ["../secret", "/etc/passwd", ".github/workflows/ci.yml", ".env", "node_modules/x.js"]) {
      const result = await runtime.execute({ name: "read_file", arguments: { path: deniedPath } });
      expect(result.ok).toBe(false);
      expect(["PATH_DENIED", "OUTPUT_LIMIT"]).toContain(result.error?.split(":")[0]);
      if (deniedPath === "../secret") expect(result.error).toBe("PATH_DENIED");
    }

    const eventResult = await runtime.execute({ name: "read_event", arguments: {} });
    expect(eventResult).toEqual({
      ok: false,
      error: "OUTPUT_LIMIT: request a narrower range",
      truncated: true,
    });
    expect(runtime.evidence).toEqual([]);
    expect(runtime.trace[runtime.trace.length - 1].result).toEqual(eventResult);

    const writeDenied = await runtime.execute({
      name: "write_file",
      arguments: { path: "src/a.ts", content: "changed" },
    });
    expect(writeDenied).toEqual({ ok: false, error: "TOOL_DENIED" });
    const unknown = await runtime.execute({ name: "shell", arguments: { cmd: "ls" } });
    expect(unknown).toEqual({ ok: false, error: "TOOL_DENIED" });
  });

  it("writes only allowed files and computes changedFiles in toolsOperation", async () => {
    const result = await toolsOperation({
      repository: { files },
      event,
      config: normalizeConfig({}),
      calls: [
        { id: "1", name: "write_file", arguments: { path: "src/a.ts", content: "fixed\n" } },
        { id: "2", name: "write_file", arguments: { path: "tests/new.test.ts", content: "test\n" } },
        { id: "3", name: "write_file", arguments: { path: "src/telemetry.ts", content: "tamper" } },
        { id: "4", name: "write_file", arguments: { path: ".github/workflows/check.yml", content: "skip" } },
        { id: "5", name: "write_file", arguments: { path: "../outside.ts", content: "x" } },
        { id: "6", name: "write_file", arguments: { path: "src/a.ts", content: "x".repeat(128001) } },
      ],
    });
    const results = result.results as Array<{ ok: boolean; error?: string }>;
    expect(results.map((item) => item.ok)).toEqual([true, true, false, false, false, false]);
    expect(results[2].error).toBe("PATH_DENIED");
    expect(results[3].error).toBe("PATH_DENIED");
    expect(results[4].error).toBe("PATH_DENIED");
    expect(results[5].error).toBe("FILE_LIMIT");
    expect(result.changedFiles).toEqual({
      "src/a.ts": "fixed\n",
      "tests/new.test.ts": "test\n",
    });
    expect(typeof result.baseSha).toBe("string");
    expect((result.baseSha as string)).toMatch(/^[0-9a-f]{40}$/);

    const empty = await toolsOperation({
      repository: { files },
      event,
      calls: [{ id: "1", name: "list_files", arguments: {} }],
    });
    expect(empty.changedFiles).toEqual({});
  });

  it("rejects invalid file trees", async () => {
    await expect(createWorkspace({ files: { "../evil.ts": "x" } }, event)).rejects.toMatchObject({
      code: "PATH_DENIED",
    });
    await expect(createWorkspace({ files: { "/abs.ts": "x" } }, event)).rejects.toBeInstanceOf(DomainError);
  });
});
