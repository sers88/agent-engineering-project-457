// Repeated-attempt runner. Every attempt calls the same runOperation that
// serves normal runs, with dryRun forced, a fresh workspace and state path,
// and without labels. A checkpoint is written after every attempt.
import { mkdir, readFile, readdir, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runOperation } from "../run.ts";
import { agentRoot } from "../workspace.ts";
import { cloneJson, hashJson, isRecord, nowIso, randomId, sha256 } from "../util.ts";
import { toolsHash } from "../tools.ts";
import { grade, type Grade, type Label, type ProbeResult } from "./grade.ts";
import { probeCandidate } from "./probe.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

export type SuiteCase = { id: string; input: Record<string, unknown>; label: Label };

export type SuiteRow = {
  caseId: string;
  repeat: number;
  mode: string;
  startedAt: string;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  modelCalls: number | null;
  attemptDir: string;
  run: Record<string, unknown>;
  probe: ProbeResult | null;
  grade: Grade;
};

async function sourceHash(files: string[]): Promise<string> {
  const parts: string[] = [];
  for (const file of files.sort()) parts.push(`${path.basename(file)}\n${await readFile(file, "utf8")}`);
  return sha256(parts.join("\n---\n")).slice(0, 16);
}

export async function graderHash(): Promise<string> {
  return sourceHash([path.join(here, "grade.ts"), path.join(here, "probe.ts")]);
}

export async function agentVersion(): Promise<string> {
  if (process.env.AGENT_VERSION) return process.env.AGENT_VERSION;
  const srcDir = path.resolve(here, "..");
  const files = (await readdir(srcDir)).filter((name) => name.endsWith(".ts")).map((name) => path.join(srcDir, name));
  return `src-${await sourceHash(files)}`;
}

function tokens(run: Record<string, unknown>, key: "inputTokens" | "outputTokens"): number | null {
  const stages = [run.investigation, run.repair].filter(isRecord);
  if (stages.length === 0) return null;
  let total = 0;
  for (const stage of stages) {
    const value = stage[key];
    if (typeof value !== "number") return null;
    total += value;
  }
  return total;
}

async function writeAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomId()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2));
  await rename(tmp, file);
}

function modelId(input: Record<string, unknown>): string {
  const model = isRecord(input.model) ? input.model : {};
  return typeof model.id === "string" && model.id ? model.id : typeof model.provider === "string" ? model.provider : "unknown";
}

export async function suiteOperation(body: Record<string, unknown>) {
  const cases: SuiteCase[] = (Array.isArray(body.cases) ? body.cases : [])
    .filter(isRecord)
    .map((item) => ({
      id: String(item.id ?? ""),
      input: isRecord(item.input) ? item.input : {},
      label: (isRecord(item.label) ? item.label : { expected: "repair" }) as Label,
    }));
  const repeats = typeof body.repeats === "number" && body.repeats > 0 ? Math.floor(body.repeats) : 1;
  const maxAttempts =
    typeof body.maxAttempts === "number" && body.maxAttempts >= 0 ? Math.floor(body.maxAttempts) : cases.length * repeats;
  const maxModelCalls = typeof body.maxModelCalls === "number" ? body.maxModelCalls : Infinity;
  const maxDurationMs = typeof body.maxDurationMs === "number" ? body.maxDurationMs : Infinity;
  const overrides = isRecord(body.overrides) ? body.overrides : {};
  const suiteId = typeof body.suiteId === "string" && body.suiteId ? body.suiteId : `suite-${Date.now()}-${randomId().slice(0, 6)}`;
  const outDir = typeof body.outDir === "string" && body.outDir ? body.outDir : path.join(agentRoot(), "var", "suite", suiteId);
  const checkpointPath = path.join(outDir, "checkpoint.json");

  const header = {
    suiteId,
    version: await agentVersion(),
    model: [...new Set(cases.map((item) => modelId({ ...item.input, ...overrides })))].join(","),
    configHash: hashJson({ overrides, configs: cases.map((item) => item.input.config ?? null) }),
    corpusHash: hashJson(cases.map((item) => ({ id: item.id, input: item.input }))),
    labelsHash: hashJson(cases.map((item) => ({ id: item.id, label: item.label }))),
    graderHash: await graderHash(),
    toolsHash: toolsHash(),
    repeats,
    maxAttempts,
    planned: cases.length * repeats,
    startedAt: nowIso(),
  };

  const rows: SuiteRow[] = [];
  let stop = "COMPLETE";
  let attempts = 0;
  let modelCallsUsed = 0;
  const started = Date.now();
  const snapshot = () => ({ ...header, rows: cloneJson(rows), stop, attempts, modelCallsUsed, updatedAt: nowIso() });

  const repeatFrom = typeof body.repeatFrom === "number" && body.repeatFrom > 0 ? Math.floor(body.repeatFrom) : 0;
  outer: for (let repeat = repeatFrom; repeat < repeatFrom + repeats; repeat++) {
    for (const item of cases) {
      if (attempts >= maxAttempts) {
        stop = "ATTEMPT_BUDGET";
        break outer;
      }
      if (modelCallsUsed >= maxModelCalls) {
        stop = "MODEL_BUDGET";
        break outer;
      }
      if (Date.now() - started >= maxDurationMs) {
        stop = "TIME_BUDGET";
        break outer;
      }
      attempts++;
      const attemptDir = path.join(outDir, "attempts", `${item.id}-r${repeat}`);
      // Case-level config (for example an exhausted budget case) wins over the experiment config.
      const mergedConfig = { ...(isRecord(overrides.config) ? overrides.config : {}), ...(isRecord(item.input.config) ? item.input.config : {}) };
      const input: Record<string, unknown> = cloneJson({
        ...item.input,
        ...overrides,
        ...(Object.keys(mergedConfig).length ? { config: mergedConfig } : {}),
      });
      input.dryRun = true;
      delete input.github;
      input.statePath = path.join(attemptDir, "state.json");
      const attemptStart = Date.now();
      const startedAt = nowIso();
      let run: Record<string, unknown>;
      try {
        run = await runOperation(input);
      } catch (error) {
        run = { mode: "unknown", stop: "HARNESS_ERROR", error: error instanceof Error ? error.message : String(error) };
      }
      let probe: ProbeResult | null = null;
      const repo = isRecord(input.repository) ? input.repository : {};
      const requests = item.label.behavior?.requests ?? [];
      if (
        requests.length > 0 &&
        typeof run.patch === "string" &&
        typeof repo.url === "string" &&
        typeof repo.ref === "string" &&
        body.probe !== false
      ) {
        probe = await probeCandidate({ repositoryUrl: repo.url, ref: repo.ref, patch: run.patch, requests }).catch(
          (error: unknown) => ({ passed: false, checks: [], error: String(error) }),
        );
      }
      const row: SuiteRow = {
        caseId: item.id,
        repeat,
        mode: typeof run.mode === "string" ? run.mode : "unknown",
        startedAt,
        durationMs: Date.now() - attemptStart,
        inputTokens: tokens(run, "inputTokens"),
        outputTokens: tokens(run, "outputTokens"),
        costUsd: typeof run.costUsd === "number" ? run.costUsd : null,
        modelCalls: typeof run.modelCalls === "number" ? run.modelCalls : null,
        attemptDir,
        run,
        probe,
        grade: grade(run, item.label, probe ?? undefined),
      };
      modelCallsUsed += row.modelCalls ?? 0;
      rows.push(row);
      await writeAtomic(path.join(attemptDir, "row.json"), row);
      await writeAtomic(checkpointPath, snapshot());
    }
  }
  const final = snapshot();
  await writeAtomic(checkpointPath, final);
  return { ...final, checkpoint: final };
}

export function summarize(result: Record<string, unknown>) {
  const rows = Array.isArray(result.rows) ? (result.rows as SuiteRow[]) : [];
  const planned = typeof result.planned === "number" ? result.planned : rows.length;
  const live = rows.filter((row) => row.mode === "live");
  const successes = live.filter((row) => row.grade.success).length;
  return {
    planned,
    executed: rows.length,
    notRun: planned - rows.length,
    live: live.length,
    mock: rows.length - live.length,
    successes,
    successRate: planned ? successes / planned : 0,
  };
}
