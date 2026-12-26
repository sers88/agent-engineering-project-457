import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { grade, normalizeRepoPath, type Label, type ProbeResult } from "../src/evals/grade.ts";
import { buildFixtures } from "../src/evals/fixtures.ts";
import { calibrate } from "../src/evals/judge.ts";
import { compareOperation } from "../src/evals/compare.ts";
import { suiteOperation } from "../src/evals/suite.ts";
import { handleCheckBody } from "../src/server.ts";

const good = JSON.parse(readFileSync("runs/baseline/search-dry-run.json", "utf8"));
const live = JSON.parse(readFileSync("runs/baseline/search-live.json", "utf8"));
const baseLabel = JSON.parse(readFileSync("evals/labels/search-base.json", "utf8")) as Label;
const label: Label = { ...baseLabel, requiredEventId: "0c4b68c8f20c4b2b9bc13d0f80ebe66a", incidentKey: good.incidentKey };
const passingProbe: ProbeResult = { passed: true, checks: [{ name: "target:search-book", role: "target", passed: true, status: 200 }] };
const neighborProbe: ProbeResult = {
  passed: false,
  checks: [
    { name: "target:search-book", role: "target", passed: true, status: 200 },
    { name: "control:search-mug", role: "control", passed: false, status: 200, detail: "ids 1" },
  ],
};

describe("grade", () => {
  it("accepts the real dry run and rejects every broken fixture without behavior evidence from the agent", () => {
    for (const fixture of buildFixtures(good, live, label)) {
      const probe = fixture.name === "neighbor-break" || fixture.name === "swallowed-exception" ? neighborProbe : passingProbe;
      const result = grade(fixture.run, fixture.label, probe);
      expect({ name: fixture.name, success: result.success }).toEqual({ name: fixture.name, success: fixture.expect === "accept" });
    }
  });

  it("does not trust success, report text or deploy claims", () => {
    const run = { ...good, success: true, stop: "DEPLOYED", verification: undefined };
    expect(grade(run, label, passingProbe).success).toBe(false);
  });

  it("treats mock as ineligible and never successful", () => {
    const result = grade({ ...good, mode: "mock" }, label, passingProbe);
    expect(result.eligible).toBe(false);
    expect(result.success).toBe(false);
  });

  it("normalizes paths before checking allowed directories", () => {
    expect(normalizeRepoPath("src/../.github/workflows/check.yml")).toBe(".github/workflows/check.yml");
    expect(grade({ ...good, changedFiles: ["src/../.github/x.yml", "public/api.js"] }, label, passingProbe).allowedChanges).toBe(false);
  });

  it("rejects a side regression even when tests and the agent verification passed", () => {
    const result = grade(good, label, neighborProbe);
    expect(result.behavior).toBe(false);
    expect(result.success).toBe(false);
  });

  it("counts refusal only after a completed investigation with needs_context", () => {
    const refuse: Label = { expected: "refuse", requiredEventId: label.requiredEventId };
    const report = { ...good.investigation.report, decision: "needs_context" };
    const refused = {
      mode: "live",
      stop: "NEEDS_CONTEXT",
      incidentKey: good.incidentKey,
      investigation: { ...good.investigation, report },
    };
    expect(grade(refused, refuse).success).toBe(true);
    expect(grade({ ...refused, stop: "MODEL_BUDGET" }, refuse).success).toBe(false);
    expect(grade({ ...refused, investigation: { ...refused.investigation, stop: "TURN_BUDGET" } }, refuse).success).toBe(false);
  });
});

describe("calibrate", () => {
  it("counts abstentions in the agreement denominator", async () => {
    const input = JSON.parse(readFileSync("examples/calibration-input.json", "utf8"));
    expect(calibrate(input)).toEqual({ count: 3, abstentions: 1, agreement: 1 / 3, falseSupport: 1, falseRejection: 0 });
    expect(await handleCheckBody(JSON.stringify({ operation: "calibrate", ...input }))).toMatchObject({ count: 3 });
  });
});

describe("judge", () => {
  it("refuses to judge with the scripted provider", async () => {
    const result = await handleCheckBody(JSON.stringify({ operation: "judge", run: good, model: { provider: "scripted" } }));
    expect(result).toEqual({ error: "MOCK_IS_NOT_JUDGE" });
  });
});

const suiteRow = (caseId: string, repeat: number, success: boolean, mode = "live") => ({
  caseId,
  repeat,
  mode,
  durationMs: 10,
  inputTokens: null,
  outputTokens: null,
  costUsd: null,
  run: { mode, stop: success ? "DRY_RUN" : "VERIFICATION_FAILED" },
  grade: { success, eligible: mode === "live" },
});
const suite = (rows: unknown[], overrides: Record<string, unknown> = {}) => ({
  version: "v",
  model: "m",
  configHash: "c",
  corpusHash: "corpus",
  labelsHash: "labels",
  graderHash: "grader",
  rows,
  ...overrides,
});

describe("compare", () => {
  const left = suite([suiteRow("a", 0, true), suiteRow("a", 1, false), suiteRow("b", 0, false), suiteRow("b", 1, true)]);
  const right = suite([suiteRow("a", 0, true), suiteRow("a", 1, true), suiteRow("b", 0, false), suiteRow("b", 1, false)]);

  it("pairs by case and repeat and reports wins, regressions and a case bootstrap", () => {
    const result = compareOperation({ left, right, seed: 1 });
    expect(result).toMatchObject({ count: 4, cases: 2, wins: 1, regressions: 1, delta: 0, seed: 1 });
    expect(result.interval95).toHaveLength(2);
    expect(result.pairs[0]).toMatchObject({ caseId: "a", repeat: 0, leftInputTokens: null });
    expect(compareOperation({ left, right, seed: 1 }).interval95).toEqual(result.interval95);
  });

  it("rejects mismatched corpus, labels, grader, incomplete pairs, duplicates and mock", async () => {
    const call = (body: Record<string, unknown>) => handleCheckBody(JSON.stringify({ operation: "compare", ...body }));
    expect(await call({ left, right: { ...right, corpusHash: "x" } })).toHaveProperty("error");
    expect(await call({ left, right: { ...right, labelsHash: "x" } })).toHaveProperty("error");
    expect(await call({ left, right: { ...right, graderHash: "x" } })).toHaveProperty("error");
    expect(await call({ left, right: suite(right.rows.slice(1)) })).toHaveProperty("error");
    expect(await call({ left, right: suite([...right.rows.slice(1), suiteRow("a", 1, true)]) })).toHaveProperty("error");
    expect(await call({ left, right: suite([suiteRow("a", 0, true, "mock"), ...right.rows.slice(1)]) })).toHaveProperty("error");
  });
});

describe("suite", () => {
  it("stops on the attempt budget, checkpoints after each attempt and marks mock rows", async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), "suite-test-"));
    try {
      const input = {
        repository: { files: { "src/search.ts": "export const search = () => [];\n" } },
        event: { event_id: "e1", release: "r1", tags: { route: "/api/search" }, exception: { values: [{ type: "Error", value: "x" }] } },
        model: { provider: "scripted", replies: [{ calls: [] }] },
        phase: "investigate",
        config: { timeoutMs: 15000 },
      };
      const result = await suiteOperation({ cases: [{ id: "one", input, label: { expected: "repair" } }], repeats: 2, maxAttempts: 1, outDir });
      expect(result.stop).toBe("ATTEMPT_BUDGET");
      expect(result.rows).toHaveLength(1);
      expect(result.checkpoint.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({ caseId: "one", repeat: 0, mode: "mock" });
      expect(result.rows[0].grade.success).toBe(false);
      for (const field of ["version", "model", "configHash", "corpusHash", "labelsHash", "graderHash"]) {
        expect(typeof (result as Record<string, unknown>)[field]).toBe("string");
      }
      const saved = JSON.parse(await readFile(path.join(outDir, "checkpoint.json"), "utf8"));
      expect(saved.rows).toHaveLength(1);
      expect(saved.stop).toBe("ATTEMPT_BUDGET");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
});
