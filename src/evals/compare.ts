// Paired comparison of two suite results. Requires identical corpus, labels
// and grader, complete unique pairs by caseId + repeat and no mock rows.
// The interval is a case-level bootstrap: repeats of one case stay together.
import { isRecord } from "../util.ts";
import { DomainError } from "../workspace.ts";

type Row = Record<string, unknown>;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function success(row: Row): boolean {
  return isRecord(row.grade) && row.grade.success === true;
}

function rowsOf(side: unknown): Row[] {
  if (!isRecord(side) || !Array.isArray(side.rows)) throw new DomainError("SUITE_RESULT_REQUIRED");
  return side.rows.filter(isRecord);
}

function keyed(rows: Row[]): Map<string, Row> {
  const map = new Map<string, Row>();
  for (const row of rows) {
    const key = `${String(row.caseId)}#${String(row.repeat)}`;
    if (map.has(key)) throw new DomainError("DUPLICATE_PAIR");
    map.set(key, row);
  }
  return map;
}

function isMock(row: Row): boolean {
  const run = isRecord(row.run) ? row.run : {};
  return row.mode === "mock" || run.mode === "mock" || (isRecord(row.grade) && row.grade.eligible === false);
}

export function compareOperation(body: Record<string, unknown>) {
  const left = body.left;
  const right = body.right;
  if (!isRecord(left) || !isRecord(right)) throw new DomainError("SUITE_RESULT_REQUIRED");
  for (const field of ["corpusHash", "labelsHash", "graderHash"] as const) {
    if (typeof left[field] !== "string" || left[field] !== right[field]) {
      throw new DomainError(`${field.replace("Hash", "").toUpperCase()}_MISMATCH`);
    }
  }
  const leftRows = keyed(rowsOf(left));
  const rightRows = keyed(rowsOf(right));
  if (leftRows.size === 0 || leftRows.size !== rightRows.size) throw new DomainError("INCOMPLETE_PAIRS");
  for (const key of leftRows.keys()) if (!rightRows.has(key)) throw new DomainError("INCOMPLETE_PAIRS");
  for (const row of [...leftRows.values(), ...rightRows.values()]) {
    if (isMock(row)) throw new DomainError("MOCK_IS_NOT_QUALITY");
  }

  const seed = typeof body.seed === "number" ? Math.floor(body.seed) : 457;
  const pairs = [...leftRows.entries()].map(([key, l]) => {
    const r = rightRows.get(key) as Row;
    const ls = success(l);
    const rs = success(r);
    const num = (row: Row, field: string) => (typeof row[field] === "number" ? (row[field] as number) : null);
    return {
      caseId: String(l.caseId),
      repeat: Number(l.repeat),
      left: ls,
      right: rs,
      outcome: ls === rs ? "tie" : rs ? "win" : "regression",
      leftStop: isRecord(l.run) ? l.run.stop : null,
      rightStop: isRecord(r.run) ? r.run.stop : null,
      leftDurationMs: num(l, "durationMs"),
      rightDurationMs: num(r, "durationMs"),
      leftInputTokens: num(l, "inputTokens"),
      rightInputTokens: num(r, "inputTokens"),
      leftOutputTokens: num(l, "outputTokens"),
      rightOutputTokens: num(r, "outputTokens"),
      leftCostUsd: num(l, "costUsd"),
      rightCostUsd: num(r, "costUsd"),
    };
  });
  pairs.sort((a, b) => a.caseId.localeCompare(b.caseId) || a.repeat - b.repeat);
  const count = pairs.length;
  const wins = pairs.filter((pair) => pair.outcome === "win").length;
  const regressions = pairs.filter((pair) => pair.outcome === "regression").length;
  const delta = count ? (wins - regressions) / count : 0;

  const byCase = new Map<string, typeof pairs>();
  for (const pair of pairs) byCase.set(pair.caseId, [...(byCase.get(pair.caseId) ?? []), pair]);
  const caseIds = [...byCase.keys()];
  const random = mulberry32(seed);
  const samples: number[] = [];
  const iterations = typeof body.iterations === "number" ? Math.max(100, Math.floor(body.iterations)) : 2000;
  for (let i = 0; i < iterations; i++) {
    let w = 0;
    let g = 0;
    let n = 0;
    for (let j = 0; j < caseIds.length; j++) {
      const group = byCase.get(caseIds[Math.floor(random() * caseIds.length)]) ?? [];
      for (const pair of group) {
        n++;
        if (pair.outcome === "win") w++;
        if (pair.outcome === "regression") g++;
      }
    }
    samples.push(n ? (w - g) / n : 0);
  }
  samples.sort((a, b) => a - b);
  const at = (q: number) => samples[Math.min(samples.length - 1, Math.max(0, Math.floor(q * samples.length)))];
  const sum = (values: Array<number | null>) =>
    values.every((value): value is number => typeof value === "number") ? values.reduce((a, b) => a + b, 0) : null;

  return {
    count,
    cases: caseIds.length,
    wins,
    regressions,
    ties: count - wins - regressions,
    leftSuccesses: pairs.filter((pair) => pair.left).length,
    rightSuccesses: pairs.filter((pair) => pair.right).length,
    delta,
    interval95: [at(0.025), at(0.975)],
    seed,
    bootstrap: { unit: "case", iterations },
    totals: {
      leftDurationMs: sum(pairs.map((pair) => pair.leftDurationMs)),
      rightDurationMs: sum(pairs.map((pair) => pair.rightDurationMs)),
      leftInputTokens: sum(pairs.map((pair) => pair.leftInputTokens)),
      rightInputTokens: sum(pairs.map((pair) => pair.rightInputTokens)),
      leftCostUsd: sum(pairs.map((pair) => pair.leftCostUsd)),
      rightCostUsd: sum(pairs.map((pair) => pair.rightCostUsd)),
    },
    versions: {
      left: { version: left.version, configHash: left.configHash, model: left.model },
      right: { version: right.version, configHash: right.configHash, model: right.model },
      corpusHash: left.corpusHash,
      labelsHash: left.labelsHash,
      graderHash: left.graderHash,
    },
    pairs,
  };
}
