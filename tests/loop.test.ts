import { afterEach, describe, expect, it } from "vitest";
import { runStage } from "../src/loop.ts";
import { createBaseModelHandle, newPassBudget, ScriptedModel } from "../src/model.ts";
import type { SdkEvent } from "../src/types.ts";
import { normalizeConfig, type ModelReply } from "../src/types.ts";
import { incidentKeyForEvent } from "../src/ingest.ts";
import { cleanupWorkspace, createWorkspace, type Workspace } from "../src/workspace.ts";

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

const incidentKey = incidentKeyForEvent(event);

const goodReport = {
  incidentKey,
  title: "Search parameter mismatch",
  facts: [{ claim: "Search reads query instead of q", refs: ["event:e1"] }],
  hypotheses: [],
  questions: [],
  action: "Read q in public/api.js and add a regression test",
  decision: "repair",
};

const workspaces: Workspace[] = [];

async function makeWorkspace(): Promise<Workspace> {
  const workspace = await createWorkspace(
    {
      files: {
        "src/search.ts": "export const search = (q: string) => q;\n",
        "public/api.js": "export const searchUrl = (term) => '/api/search?query=' + term;\n",
      },
    },
    event,
  );
  workspaces.push(workspace);
  return workspace;
}

afterEach(async () => {
  for (const workspace of workspaces.splice(0)) await cleanupWorkspace(workspace);
});

async function runScripted(replies: ModelReply[], configOverrides: Record<string, unknown> = {}, stage: "investigate" | "repair" = "investigate") {
  const workspace = await makeWorkspace();
  const handle = await createBaseModelHandle({ provider: "scripted", id: "scripted-test", replies });
  try {
    const config = normalizeConfig({ timeoutMs: 15000, ...configOverrides });
    return await runStage({
      stage,
      workspace,
      event,
      config,
      incidentKey,
      baseModel: handle,
      passBudget: newPassBudget(config.maxModelCalls),
    });
  } finally {
    await handle.close();
  }
}

describe("agent loop with scripted model", () => {
  it("accepts a valid report after tool calls and simply passes the event reference", async () => {
    const result = await runScripted([
      { calls: [{ name: "read_event", arguments: {} }, { name: "read_file", arguments: { path: "src/search.ts" } }] },
      { report: goodReport },
    ]);
    expect(result.stop).toBe("COMPLETE");
    expect(result.report?.incidentKey).toBe(incidentKey);
    expect(result.validationErrors).toEqual([]);
    expect(result.calls).toBe(2);
    expect(result.turns).toBe(2);
    expect(result.evidence.map((item) => item.kind)).toEqual(["event", "source"]);
    expect(result.trace.map((item) => item.name)).toEqual(["read_event", "read_file"]);
    expect(result.inputTokens).toBeNull();
    expect(result.outputTokens).toBeNull();
    expect(result.costUsd).toBeNull();
  });

  it("returns a rejection code to the model and accepts the corrected report", async () => {
    const badReport = { ...goodReport, facts: [{ claim: "bad ref", refs: [] }] };
    const result = await runScripted([
      { calls: [{ name: "read_event", arguments: {} }, { name: "read_file", arguments: { path: "src/search.ts" } }] },
      { report: badReport },
      { report: goodReport },
      { report: goodReport },
    ]);
    expect(result.stop).toBe("COMPLETE");
    expect(result.validationErrors).toEqual(["UNKNOWN_EVIDENCE"]);
    expect(result.turns).toBe(3);
    expect(result.report?.facts[0].claim).toBe("Search reads query instead of q");
  });

  it("stops on empty replies, turn budget and tool budget", async () => {
    const empty = await runScripted([{}]);
    expect(empty.stop).toBe("EMPTY_MODEL_REPLY");
    expect(empty.report).toBeNull();

    const turn = await runScripted([
      { calls: [{ name: "read_event", arguments: {} }] },
    ], { maxTurns: 1 });
    expect(turn.stop).toBe("TURN_BUDGET");
    expect(turn.turns).toBe(1);
    expect(turn.calls).toBe(1);

    const tools = await runScripted([
      {
        calls: [
          { name: "read_event", arguments: {} },
          { name: "list_files", arguments: {} },
          { name: "list_files", arguments: {} },
        ],
      },
    ], { maxToolCalls: 2 });
    expect(tools.stop).toBe("TOOL_BUDGET");
    expect(tools.calls).toBe(2);
    expect(tools.trace).toHaveLength(2);
  });

  it("records denied tool calls and enforces shared model budget", async () => {
    const denied = await runScripted([
      { calls: [{ name: "shell", arguments: { cmd: "ls" } }] },
      { calls: [{ name: "read_event", arguments: {} }, { name: "read_file", arguments: { path: "src/search.ts" } }] },
      { report: goodReport },
    ]);
    expect(denied.stop).toBe("COMPLETE");
    expect(denied.trace[0].name).toBe("shell");
    expect(denied.trace[0].result).toEqual({ ok: false, error: "TOOL_DENIED" });
    expect(denied.validationErrors).toEqual([]);

    const writeDenied = await runScripted([
      { calls: [{ name: "write_file", arguments: { path: "src/search.ts", content: "x" } }] },
    ], { maxTurns: 1 });
    expect(writeDenied.stop).toBe("TURN_BUDGET");
    expect(writeDenied.trace[0].result).toEqual({ ok: false, error: "TOOL_DENIED" });

    const workspace = await makeWorkspace();
    const handle = await createBaseModelHandle({
      provider: "scripted",
      id: "shared-budget",
      replies: [
        {
          calls: [{ name: "read_event", arguments: {} }, { name: "read_file", arguments: { path: "src/search.ts" } }],
          inputTokens: 10,
          outputTokens: 4,
          costUsd: 0.01,
        },
        { report: goodReport, inputTokens: 20, outputTokens: 6, costUsd: 0.02 },
      ],
    });
    try {
      const config = normalizeConfig({ timeoutMs: 15000, maxModelCalls: 2 });
      const passBudget = newPassBudget(config.maxModelCalls);
      const first = await runStage({
        stage: "investigate",
        workspace,
        event,
        config,
        incidentKey,
        baseModel: handle,
        passBudget,
      });
      expect(first.stop).toBe("COMPLETE");
      expect(first.turns).toBe(2);
      expect(first.inputTokens).toBe(30);
      expect(first.outputTokens).toBe(10);
      expect(first.costUsd).toBeCloseTo(0.03, 10);

      const second = await runStage({
        stage: "repair",
        workspace,
        event,
        config,
        incidentKey,
        baseModel: handle,
        passBudget,
        externalEvidence: first.evidence,
      });
      expect(second.stop).toBe("MODEL_BUDGET");
      expect(second.turns).toBe(0);
      expect((handle.model as ScriptedModel).callsMade).toBe(2);
    } finally {
      await handle.close();
      await cleanupWorkspace(workspace);
      const index = workspaces.indexOf(workspace);
      if (index >= 0) workspaces.splice(index, 1);
    }
  });

  it("supports repair stage and inherits external investigation evidence", async () => {
    const workspace = await makeWorkspace();
    const handle = await createBaseModelHandle({
      provider: "scripted",
      id: "repair-test",
      replies: [
        { calls: [{ name: "read_event", arguments: {} }], inputTokens: 0, outputTokens: 0 },
        {
          report: {
            ...goodReport,
            facts: [{ claim: "Fixed search", refs: ["event:e1", "source:src/search.ts:1-1:000000000000"] }],
          },
          inputTokens: 5,
          outputTokens: 2,
        },
      ],
    });
    try {
      const config = normalizeConfig({ timeoutMs: 15000 });
      const externalEvidence = [
        { id: "source:src/search.ts:1-1:000000000000", kind: "source" as const, value: { path: "src/search.ts", from: 1, lines: [] } },
      ];
      const result = await runStage({
        stage: "repair",
        workspace,
        event,
        config,
        incidentKey,
        baseModel: handle,
        passBudget: newPassBudget(config.maxModelCalls),
        externalEvidence,
      });
      expect(result.stop).toBe("COMPLETE");
      expect(result.inputTokens).toBe(5);
      expect(result.outputTokens).toBe(2);
      expect(result.costUsd).toBeNull();
      expect(result.evidence.map((item) => item.id)).toEqual(["event:e1"]);
    } finally {
      await handle.close();
      await cleanupWorkspace(workspace);
      const index = workspaces.indexOf(workspace);
      if (index >= 0) workspaces.splice(index, 1);
    }
  });
});
