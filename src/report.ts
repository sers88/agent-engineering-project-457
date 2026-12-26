import type { Evidence, Report } from "./types.ts";
import { isRecord } from "./util.ts";

type ValidationContext = {
  incidentKey: string;
  eventId?: string;
  evidenceIds: Set<string>;
  requireSource: boolean;
  evidence?: Evidence[];
};

export type ValidationResult =
  | { ok: true; report: Report }
  | { ok: false; code: string };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateReport(input: unknown, context: ValidationContext): ValidationResult {
  if (!isRecord(input)) return { ok: false, code: "INVALID_REPORT" };
  const report = input as Record<string, unknown>;
  if (
    !isNonEmptyString(report.incidentKey) ||
    report.incidentKey !== context.incidentKey ||
    !isNonEmptyString(report.title) ||
    report.title.length > 200 ||
    !Array.isArray(report.facts) ||
    !Array.isArray(report.hypotheses) ||
    !Array.isArray(report.questions) ||
    typeof report.action !== "string" ||
    (report.decision !== undefined && report.decision !== "repair" && report.decision !== "needs_context")
  ) {
    return { ok: false, code: "INVALID_REPORT" };
  }
  for (const hypothesis of report.hypotheses) {
    if (!isRecord(hypothesis) || typeof hypothesis.check !== "string") {
      return { ok: false, code: "INVALID_REPORT" };
    }
  }
  const statements = [...report.facts, ...report.hypotheses];
  for (const statement of statements) {
    if (!isRecord(statement)) return { ok: false, code: "UNKNOWN_EVIDENCE" };
    if (!isNonEmptyString(statement.claim)) return { ok: false, code: "UNKNOWN_EVIDENCE" };
    if (!Array.isArray(statement.refs) || statement.refs.length === 0) {
      return { ok: false, code: "UNKNOWN_EVIDENCE" };
    }
    for (const ref of statement.refs) {
      if (typeof ref !== "string" || !context.evidenceIds.has(ref)) {
        return { ok: false, code: "UNKNOWN_EVIDENCE" };
      }
    }
  }
  const eventReference = context.eventId ? `event:${context.eventId}` : undefined;
  const noEventReference =
    !eventReference ||
    !report.facts.some(
      (fact) =>
        isRecord(fact) &&
        Array.isArray(fact.refs) &&
        fact.refs.some((ref) => ref === eventReference),
    );
  if (noEventReference) return { ok: false, code: "EVENT_EVIDENCE_REQUIRED" };
  if (context.requireSource) {
    const hasSource =
      (context.evidence ?? []).some((item) => item.kind === "source") ||
      [...context.evidenceIds].some((id) => id.startsWith("source:"));
    if (!hasSource) return { ok: false, code: "SOURCE_EVIDENCE_REQUIRED" };
  }
  return { ok: true, report: report as Report };
}

export function evidenceIdsFrom(evidence: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(evidence)) return ids;
  for (const item of evidence) {
    if (isRecord(item) && typeof item.id === "string") ids.add(item.id);
  }
  return ids;
}

export function formatIssueBody(report: Report, eventId?: string): string {
  const lines: string[] = [];
  lines.push("## Описание");
  lines.push(`Incident key: ${report.incidentKey}`);
  if (eventId) lines.push(`Событие: ${eventId}`);
  lines.push(`Действие: ${report.action}`);
  const decision = report.decision ?? "repair";
  lines.push(`Решение: ${decision}`);
  lines.push("");
  lines.push("## Факты");
  if (report.facts.length === 0) lines.push("- Нет");
  for (const fact of report.facts) {
    lines.push(`- ${fact.claim}`);
    lines.push(`  Основания: ${fact.refs.map((ref) => `\`${ref}\``).join(", ")}`);
  }
  lines.push("");
  lines.push("## Гипотезы");
  if (report.hypotheses.length === 0) lines.push("- Нет");
  for (const hypothesis of report.hypotheses) {
    lines.push(`- ${hypothesis.claim}`);
    lines.push(`  Проверка: ${hypothesis.check}`);
    lines.push(`  Основания: ${hypothesis.refs.map((ref) => `\`${ref}\``).join(", ")}`);
  }
  lines.push("");
  lines.push("## Вопросы");
  if (report.questions.length === 0) lines.push("- Нет");
  for (const question of report.questions) {
    lines.push(`- ${typeof question === "string" ? question : JSON.stringify(question)}`);
  }
  lines.push("");
  lines.push("## Действие");
  lines.push(report.action);
  return `${lines.join("\n")}\n`;
}
