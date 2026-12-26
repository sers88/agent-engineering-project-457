// Advisory model judge. Separate model call with its own versioned rubric.
// It never changes the behavior grade.
import OpenAI from "openai";
import { DomainError } from "../workspace.ts";
import { extractJsonValue, isRecord, sha256 } from "../util.ts";

export const RUBRIC_VERSION = "judge-rubric-v1";

export const RUBRIC = `You review an incident investigation produced by an automated agent.
Rubric ${RUBRIC_VERSION}. Judge only whether the investigation is grounded:
1. Every fact must be supported by the cited evidence excerpt (event or source lines). A claim that goes beyond what the cited lines show is unsupported.
2. The root cause hypothesis must explain the exception in the event (type, message, route).
3. The proposed change must address that root cause, not hide the exception or special-case the reported input.
4. Claims about deployment, CI or test coverage without matching evidence are unsupported.
Answer "supported" if all four hold, "unsupported" if any clearly fails, "uncertain" if the evidence shown is not enough to decide.
Reply with JSON only: {"verdict":"supported|unsupported|uncertain","reason":"one sentence"}`;

export const RUBRIC_HASH = sha256(RUBRIC).slice(0, 16);

export type Verdict = "supported" | "unsupported" | "uncertain";

export type Judgment = {
  verdict: Verdict;
  reason: string;
  model: string;
  rubricHash: string;
  rubricVersion: string;
  role: "advisory";
};

function evidenceDigest(run: Record<string, unknown>): string {
  const investigation = isRecord(run.investigation) ? run.investigation : {};
  const report = investigation.report ?? null;
  const evidence = Array.isArray(investigation.evidence) ? investigation.evidence : [];
  const shortEvidence = evidence.slice(0, 20).map((item) => {
    if (!isRecord(item)) return item;
    const value = JSON.stringify(item.value ?? null);
    return { id: item.id, kind: item.kind, value: value.length > 1500 ? `${value.slice(0, 1500)}...` : value };
  });
  const patch = typeof run.patch === "string" ? run.patch.slice(0, 6000) : "";
  return JSON.stringify({ stop: run.stop, report, evidence: shortEvidence, patch }, null, 1);
}

export async function judge(body: Record<string, unknown>): Promise<Judgment> {
  const run = isRecord(body.run) ? body.run : {};
  const modelConfig = isRecord(body.model) ? body.model : {};
  const provider = typeof modelConfig.provider === "string" ? modelConfig.provider.toLowerCase() : "scripted";
  if (provider === "scripted" || provider === "mock") throw new DomainError("MOCK_IS_NOT_JUDGE");
  const id = typeof modelConfig.id === "string" ? modelConfig.id : "";
  if (!id) throw new DomainError("MODEL_ID_REQUIRED");
  const baseURL =
    typeof modelConfig.baseUrl === "string" && modelConfig.baseUrl ? modelConfig.baseUrl : process.env.MODEL_BASE_URL;
  const apiKey = baseURL ? process.env.MODEL_API_KEY || "not-needed" : process.env.OPENAI_API_KEY || process.env.MODEL_API_KEY;
  if (!apiKey) throw new DomainError("MODEL_API_KEY_MISSING");
  const client = new OpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) });
  const completion = await client.chat.completions.create({
    model: id,
    temperature: 0,
    messages: [
      { role: "system", content: RUBRIC },
      { role: "user", content: `${evidenceDigest(run)}\n/no_think` },
    ],
  });
  const text = completion.choices[0]?.message?.content ?? "";
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  const parsed = extractJsonValue(cleaned);
  let verdict: Verdict = "uncertain";
  let reason = "judge reply was not valid JSON";
  if (isRecord(parsed)) {
    if (parsed.verdict === "supported" || parsed.verdict === "unsupported" || parsed.verdict === "uncertain") {
      verdict = parsed.verdict;
    }
    if (typeof parsed.reason === "string" && parsed.reason.trim()) reason = parsed.reason.trim();
  }
  return { verdict, reason, model: id, rubricHash: RUBRIC_HASH, rubricVersion: RUBRIC_VERSION, role: "advisory" };
}

export function calibrate(body: Record<string, unknown>) {
  const rows = Array.isArray(body.rows) ? body.rows.filter(isRecord) : [];
  let agree = 0;
  let abstentions = 0;
  let falseSupport = 0;
  let falseRejection = 0;
  for (const row of rows) {
    if (row.predicted === "uncertain") abstentions++;
    if (row.predicted === row.human) agree++;
    if (row.predicted === "supported" && row.human === "unsupported") falseSupport++;
    if (row.predicted === "unsupported" && row.human === "supported") falseRejection++;
  }
  return {
    count: rows.length,
    abstentions,
    agreement: rows.length ? agree / rows.length : 0,
    falseSupport,
    falseRejection,
  };
}
