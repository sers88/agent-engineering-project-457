// Eval command line. Labels are loaded here and never passed to the agent.
//   node src/eval-cli.ts suite --split dev --cases a,b --repeats 3 --config evals/configs/baseline.json --out runs/suites/NAME
//   node src/eval-cli.ts suite --split holdout --final --config ... --out ...
//   node src/eval-cli.ts acceptance --out reports/grader-acceptance
//   node src/eval-cli.ts judge --rows evals/calibration/rows.json --config evals/configs/baseline.json --out evals/calibration/judge.json
//   node src/eval-cli.ts compare --left A/result.json --right B/result.json --out C.json
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { grade, type Label } from "./evals/grade.ts";
import { probeCandidate } from "./evals/probe.ts";
import { suiteOperation, summarize } from "./evals/suite.ts";
import { compareOperation } from "./evals/compare.ts";
import { calibrate, judge, RUBRIC_HASH, RUBRIC_VERSION } from "./evals/judge.ts";
import { buildFixtures } from "./evals/fixtures.ts";

const args = process.argv.slice(2);
const command = args[0];
const opt = (name: string, fallback?: string) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const flag = (name: string) => args.includes(`--${name}`);
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const writeJson = (file: string, data: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
};
const evalsDir = opt("evals", "evals") as string;

function loadCases(split: string, ids?: string[]) {
  const splits = readJson(path.join(evalsDir, "splits.json"));
  const allowed = (splits.cases as Array<{ id: string; split: string }>).filter((item) => item.split === split);
  const chosen = ids ? allowed.filter((item) => ids.includes(item.id)) : allowed;
  if (ids && chosen.length !== ids.length) throw new Error(`unknown or wrong-split case in ${ids.join(",")}`);
  return chosen.map((item) => ({
    id: item.id,
    input: readJson(path.join(evalsDir, "corpus", "cases", `${item.id}.json`)).input,
    label: readJson(path.join(evalsDir, "labels", `${item.id}.json`)) as Label,
  }));
}

async function main() {
  if (command === "suite") {
    const split = opt("split", "dev") as string;
    if (split === "holdout" && !flag("final")) throw new Error("holdout needs --final; it is run once after choosing a config");
    const ids = opt("cases")?.split(",").filter(Boolean);
    const configFile = opt("config");
    const config = configFile ? readJson(configFile) : {};
    const out = opt("out", `runs/suites/${Date.now()}`) as string;
    const cases = loadCases(split, ids);
    const result = await suiteOperation({
      cases,
      repeats: Number(opt("repeats", "3")),
      maxAttempts: Number(opt("max-attempts", String(cases.length * Number(opt("repeats", "3"))))),
      ...(opt("max-model-calls") ? { maxModelCalls: Number(opt("max-model-calls")) } : {}),
      ...(opt("max-duration-ms") ? { maxDurationMs: Number(opt("max-duration-ms")) } : {}),
      overrides: config.overrides ?? {},
      repeatFrom: Number(opt("repeat-from", "0")),
      suiteId: path.basename(out),
      outDir: out,
    });
    const { checkpoint: _checkpoint, ...rest } = result;
    writeJson(path.join(out, "result.json"), { ...rest, configName: config.name ?? null, split, summary: summarize(result) });
    console.log(JSON.stringify(summarize(result)));
    return;
  }
  if (command === "acceptance") {
    const out = opt("out", "reports/grader-acceptance") as string;
    const good = readJson("runs/baseline/search-dry-run.json");
    const live = readJson("runs/baseline/search-live.json");
    const label = readJson(path.join(evalsDir, "labels", "search-base.json")) as Label;
    const searchLabel: Label = { ...label, requiredEventId: "0c4b68c8f20c4b2b9bc13d0f80ebe66a", incidentKey: good.incidentKey };
    const fixtures = buildFixtures(good, live, searchLabel);
    const rows = [];
    for (const fixture of fixtures) {
      const repo = fixture.run.patch ? { url: opt("repo", "/repos/incident-lab") as string, ref: String(fixture.run.baseSha) } : null;
      const probe =
        repo && fixture.label.behavior && typeof fixture.run.patch === "string" && fixture.run.patch
          ? await probeCandidate({ repositoryUrl: repo.url, ref: repo.ref, patch: fixture.run.patch, requests: fixture.label.behavior.requests })
          : undefined;
      const result = grade(fixture.run, fixture.label, probe);
      const accepted = result.success;
      rows.push({
        name: fixture.name,
        description: fixture.description,
        synthetic: fixture.synthetic,
        expected: fixture.label.expected,
        expect: fixture.expect,
        accepted,
        correct: accepted === (fixture.expect === "accept"),
        grade: result,
        probe: probe ?? null,
      });
      writeJson(path.join(out, "fixtures", `${fixture.name}.json`), { label: fixture.label, run: fixture.run });
    }
    writeJson(path.join(out, "acceptance.json"), rows);
    const flags = ["eligible", "completed", "references", "event", "allowedChanges", "paths", "regressionTest", "behavior", "publication"] as const;
    const yn = (value: boolean) => (value ? "да" : "нет");
    const lines = [
      "| Результат | Ожидание | Принят | Верно | " + flags.join(" | ") + " | Причины отказа |",
      "| --- | --- | --- | --- | " + flags.map(() => "---").join(" | ") + " | --- |",
      ...rows.map((row) =>
        `| ${row.name} | ${row.expect === "accept" ? "принять" : "отклонить"} (${row.expected}) | ${yn(row.accepted)} | ${yn(row.correct)} | ` +
          flags.map((name) => yn(row.grade[name])).join(" | ") +
          ` | ${row.grade.reasons.slice(0, 4).join(", ")} |`,
      ),
    ];
    writeFileSync(path.join(out, "table.md"), `${lines.join("\n")}\n`);
    console.log(lines.join("\n"));
    if (rows.some((row) => !row.correct)) process.exitCode = 1;
    return;
  }
  if (command === "judge") {
    const rows = readJson(opt("rows") as string) as Array<{ id: string; runFile: string; human: string }>;
    const config = readJson(opt("config") as string);
    const out = opt("out") as string;
    const results = [];
    for (const row of rows) {
      const run = readJson(row.runFile);
      const verdict = await judge({ run, model: config.overrides.model });
      results.push({ ...row, predicted: verdict.verdict, reason: verdict.reason, model: verdict.model, rubricHash: verdict.rubricHash });
      writeJson(out, { rubricVersion: RUBRIC_VERSION, rubricHash: RUBRIC_HASH, rows: results });
    }
    const metrics = calibrate({ rows: results });
    writeJson(out, { rubricVersion: RUBRIC_VERSION, rubricHash: RUBRIC_HASH, model: config.overrides.model.id, rows: results, metrics });
    console.log(JSON.stringify(metrics));
    return;
  }
  if (command === "compare") {
    const left = readJson(opt("left") as string);
    const right = readJson(opt("right") as string);
    const result = compareOperation({ left, right, seed: Number(opt("seed", "457")) });
    writeJson(opt("out") as string, result);
    const { pairs: _pairs, ...head } = result;
    console.log(JSON.stringify(head, null, 2));
    return;
  }
  if (command === "merge") {
    // Joins parts of one configuration run repeat by repeat. Hashes must match.
    const parts = (opt("parts") as string).split(",").map((file) => readJson(file));
    const head = parts[0];
    for (const part of parts) {
      for (const field of ["version", "model", "configHash", "corpusHash", "labelsHash", "graderHash"]) {
        if (part[field] !== head[field]) throw new Error(`${field} differs between parts`);
      }
    }
    const rows = parts.flatMap((part) => part.rows);
    const merged = {
      ...head,
      suiteId: opt("name", head.suiteId),
      repeats: parts.reduce((sum, part) => sum + part.repeats, 0),
      planned: parts.reduce((sum, part) => sum + part.planned, 0),
      attempts: rows.length,
      stop: parts.every((part) => part.stop === "COMPLETE") ? "COMPLETE" : parts.find((part) => part.stop !== "COMPLETE").stop,
      parts: parts.map((part) => part.suiteId),
      rows,
    };
    writeJson(opt("out") as string, { ...merged, summary: summarize(merged) });
    console.log(JSON.stringify(summarize(merged)));
    return;
  }
  if (command === "list") {
    console.log(readdirSync(path.join(evalsDir, "corpus", "cases")).join("\n"));
    return;
  }
  throw new Error(`unknown command ${command}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
