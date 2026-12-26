import { describe, expect, it } from "vitest";
import { incidentKeyForEvent, ingestEvents } from "../src/ingest.ts";
import { formatIssueBody, validateReport } from "../src/report.ts";
import type { Evidence, Report, SdkEvent } from "../src/types.ts";

const event: SdkEvent = {
  event_id: "e1",
  timestamp: 1793000000,
  release: "6968c2cd34e4de101a3caa9693fa915942ee63bc",
  environment: "lab",
  tags: { route: "/api/search", run_id: "first-run", request_id: "r1" },
  exception: {
    values: [
      {
        type: "Error",
        value: "Missing required search parameter q",
        stacktrace: {
          frames: [
            { filename: "/app/src/server.ts", function: "handle", lineno: 40, in_app: true },
            { filename: "/app/src/search.ts", function: "searchProducts", lineno: 7, in_app: true },
          ],
        },
      },
    ],
  },
};

const sourceEvidence: Evidence = {
  id: "source:src/search.ts:1-10:0123456789ab",
  kind: "source",
  value: { path: "src/search.ts", from: 1, lines: [] },
};
const eventEvidence: Evidence = { id: "event:e1", kind: "event", value: event };

function validReport(overrides: Partial<Report> = {}): Report {
  return {
    incidentKey: incidentKeyForEvent(event),
    title: "Search ignores q",
    facts: [{ claim: "Search reads query", refs: ["event:e1", sourceEvidence.id] }],
    hypotheses: [],
    questions: [],
    action: "Use q in public/api.js and add regression test",
    decision: "repair",
    ...overrides,
  };
}

describe("ingest", () => {
  it("builds the documented key and incident", () => {
    const result = ingestEvents(JSON.stringify(event));
    expect(result.rejected).toEqual([]);
    expect(result.incidents).toHaveLength(1);
    expect(result.incidents[0].key).toBe("49f826090fbbb527d9218cc6");
    expect(result.incidents[0].route).toBe("/api/search");
    expect(result.incidents[0].type).toBe("Error");
    expect(result.incidents[0].message).toBe("Missing required search parameter q");
    expect(result.incidents[0].events).toHaveLength(1);
  });

  it("deduplicates events, groups locations, filters and rejects broken lines", () => {
    const otherFunction: SdkEvent = {
      ...event,
      event_id: "e2",
      exception: {
        values: [
          {
            type: "Error",
            value: "Other failure",
            stacktrace: {
              frames: [
                { filename: "/app/src/server.ts", function: "handle", in_app: true },
                { filename: "/app/src/search.ts", function: "buildIndex", in_app: true },
              ],
            },
          },
        ],
      },
    };
    const sameGroup: SdkEvent = { ...event, event_id: "e3", tags: { ...event.tags, run_id: "second-run" } };
    const lines = [
      JSON.stringify(event),
      "not json",
      JSON.stringify({ hello: "world" }),
      JSON.stringify(event),
      JSON.stringify(otherFunction),
      JSON.stringify(sameGroup),
    ].join("\n");
    const result = ingestEvents(lines);
    expect(result.incidents).toHaveLength(2);
    expect(result.incidents[0].events.map((item) => item.event_id)).toEqual(["e1", "e3"]);
    expect(result.incidents[1].events.map((item) => item.event_id)).toEqual(["e2"]);
    expect(result.rejected.map((item) => item.line)).toEqual([2, 3]);
    expect(incidentKeyForEvent(otherFunction)).not.toBe(incidentKeyForEvent(event));

    const filtered = ingestEvents(lines, { runId: "first-run" });
    expect(filtered.incidents.flatMap((incident) => incident.events.map((item) => item.event_id))).toEqual([
      "e1",
      "e2",
    ]);
    const byRelease = ingestEvents(lines, { release: "missing" });
    expect(byRelease.incidents).toEqual([]);
  });
});

describe("report validation", () => {
  const context = {
    incidentKey: incidentKeyForEvent(event),
    eventId: "e1",
    evidenceIds: new Set([eventEvidence.id, sourceEvidence.id]),
    requireSource: true,
    evidence: [eventEvidence, sourceEvidence],
  };

  it("accepts a valid report and formats the issue body", () => {
    const result = validateReport(validReport(), context);
    expect(result.ok).toBe(true);
    const body = formatIssueBody(validReport(), "e1");
    expect(body).toContain("Incident key: 49f826090fbbb527d9218cc6");
    expect(body).toContain("event:e1");
  });

  it("returns the first error in contract order", () => {
    expect(validateReport(null, context)).toEqual({ ok: false, code: "INVALID_REPORT" });
    expect(
      validateReport(validReport({ title: "x".repeat(201) }), context),
    ).toEqual({ ok: false, code: "INVALID_REPORT" });
    expect(
      validateReport(validReport({ decision: "skip" as never }), context),
    ).toEqual({ ok: false, code: "INVALID_REPORT" });
    expect(
      validateReport(validReport({ incidentKey: "other" }), context),
    ).toEqual({ ok: false, code: "INVALID_REPORT" });
    expect(
      validateReport(
        validReport({ facts: [{ claim: "f", refs: [eventEvidence.id, "source:nope"] }] }),
        context,
      ),
    ).toEqual({ ok: false, code: "UNKNOWN_EVIDENCE" });
    expect(
      validateReport(validReport({ facts: [{ claim: "f", refs: [sourceEvidence.id] }] }), context),
    ).toEqual({ ok: false, code: "EVENT_EVIDENCE_REQUIRED" });
    expect(
      validateReport(
        validReport({ facts: [{ claim: "f", refs: [eventEvidence.id] }] }),
        { ...context, evidence: [eventEvidence], evidenceIds: new Set([eventEvidence.id]) },
      ),
    ).toEqual({ ok: false, code: "SOURCE_EVIDENCE_REQUIRED" });
    expect(
      validateReport(
        validReport({ facts: [{ claim: "f", refs: [eventEvidence.id] }] }),
        { ...context, requireSource: false, evidence: [eventEvidence], evidenceIds: new Set([eventEvidence.id]) },
      ),
    ).toMatchObject({ ok: true });
  });
});
