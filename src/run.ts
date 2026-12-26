import { createBaseModelHandle, newPassBudget } from "./model.ts";
import {
  GithubClient,
  parseGithubConfig,
  pollCi,
  publishPr,
  repairCommitMessage,
  type ResolvedGithubConfig,
} from "./github.ts";
import { incidentKeyForEvent } from "./ingest.ts";
import { runStage } from "./loop.ts";
import { isSupportedRoute, routeFromEvent, verifyApp } from "./verify.ts";
import { normalizeConfig, type ChecksResult, type Publication, type Report, type SdkEvent, type Verification } from "./types.ts";
import {
  DomainError,
  changedFiles,
  cleanupWorkspace,
  commitCandidate,
  createWorkspace,
  ensureDependencies,
  readTreeSha,
  runChecks,
  runRegressionOnBase,
  trackedFilesAtHead,
  type Workspace,
} from "./workspace.ts";
import { readState, repositoryIdentity, stateMatches, writeStateAtomic, type WorkflowState } from "./state.ts";
import { hashJson, isRecord, nowIso } from "./util.ts";
import { toolsHash } from "./tools.ts";

type Phase = "investigate" | "repair" | "ci";

type RunBase = {
  mode: string;
  model: string;
  incidentKey: string;
  configHash: string;
  inputHash: string;
  toolsHash: string;
};

function modelMeta(modelInput: unknown): { mode: string; model: string } {
  const config = isRecord(modelInput) ? modelInput : {};
  const provider = typeof config.provider === "string" ? config.provider.toLowerCase() : "scripted";
  const mode = provider === "scripted" || provider === "mock" ? "mock" : "live";
  const model =
    typeof config.id === "string" && config.id
      ? config.id
      : typeof config.provider === "string" && config.provider
        ? config.provider
        : "unknown";
  return { mode, model };
}

function stateRecord(publication: Publication): Publication {
  const allowed = [
    "issueUrl",
    "issueNumber",
    "prUrl",
    "prNumber",
    "commitSha",
    "treeSha",
    "branch",
    "ciStatus",
    "ciUrl",
  ] as const;
  const result: Publication = {};
  for (const key of allowed) {
    if (publication[key] !== undefined) (result as Record<string, unknown>)[key] = publication[key];
  }
  return result;
}

async function saveState(options: {
  statePath?: string;
  dryRun: boolean;
  identityRepository: string;
  incidentKey: string;
  release: string;
  stage: Phase;
  baseSha?: string;
  publication: Publication;
}): Promise<void> {
  if (!options.statePath || options.dryRun) return;
  const state: WorkflowState = {
    schemaVersion: 1,
    repository: options.identityRepository,
    incidentKey: options.incidentKey,
    release: options.release,
    stage: options.stage,
    ...(options.baseSha ? { baseSha: options.baseSha } : {}),
    updatedAt: nowIso(),
    publication: stateRecord(options.publication),
  };
  await writeStateAtomic(options.statePath, state);
}

function ciStopFor(status: "success" | "failure" | "pending"): string {
  if (status === "success") return "PR_OPENED";
  if (status === "failure") return "CI_FAILED";
  return "CI_PENDING";
}

export async function runOperation(rawInput: unknown): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  const input = isRecord(rawInput) ? rawInput : {};
  const repository = input.repository;
  const event = isRecord(input.event) ? (input.event as unknown as SdkEvent) : ({} as SdkEvent);
  const config = normalizeConfig(input.config);
  const incidentKey = incidentKeyForEvent(event);
  const phase: Phase =
    input.phase === "investigate" || input.phase === "ci" || input.phase === "repair"
      ? input.phase
      : "repair";
  const dryRun = input.dryRun === true;
  const statePath = typeof input.statePath === "string" && input.statePath ? input.statePath : undefined;
  const modelInfo = modelMeta(input.model);
  const base: RunBase = {
    mode: modelInfo.mode,
    model: modelInfo.model,
    incidentKey,
    configHash: hashJson(config),
    inputHash: hashJson(input),
    toolsHash: toolsHash(),
  };

  const finish = (fields: Record<string, unknown>): Record<string, unknown> => {
    const stages = [fields.investigation, fields.repair].filter(
      (value): value is Record<string, unknown> => isRecord(value),
    );
    const withStats: Record<string, unknown> = {};
    if (stages.length > 0) {
      withStats.modelCalls = stages.reduce(
        (total, stage) => total + (typeof stage.turns === "number" ? stage.turns : 0),
        0,
      );
      const costs = stages.map((stage) => (typeof stage.costUsd === "number" ? stage.costUsd : null));
      withStats.costUsd =
        costs.length > 0 && costs.every((value): value is number => typeof value === "number")
          ? costs.reduce((total, value) => total + value, 0)
          : null;
    }
    return {
      ...base,
      ...fields,
      ...withStats,
      durationMs: Date.now() - startedAt,
    };
  };

  const rawGithub = input.github;
  const hasGithub = rawGithub !== undefined && rawGithub !== null;
  let githubConfig: ResolvedGithubConfig | undefined;
  if (hasGithub) {
    const parsed = parseGithubConfig(rawGithub);
    if (!parsed.ok) {
      return finish({ stop: "GITHUB_TARGET_DENIED" });
    }
    githubConfig = parsed.config;
  }

  const identityRepo = repositoryIdentity(repository, githubConfig);
  let state: WorkflowState | null = null;
  if (statePath) {
    try {
      state = await readState(statePath);
    } catch {
      return finish({
        stop: "STATE_INPUT_MISMATCH",
        error: "STATE_INPUT_MISMATCH",
      });
    }
    if (
      state &&
      !stateMatches(state, {
        repository: identityRepo,
        incidentKey,
        release: typeof event.release === "string" ? event.release : "",
      })
    ) {
      return finish({
        stop: "STATE_INPUT_MISMATCH",
        error: "STATE_INPUT_MISMATCH",
      });
    }
  }

  if (phase === "ci") {
    const savedPublication = isRecord(state?.publication) ? (state?.publication as Publication) : {};
    const savedCommit =
      typeof savedPublication.commitSha === "string" && savedPublication.commitSha
        ? savedPublication.commitSha
        : undefined;
    if (!statePath || !savedCommit) {
      return finish({
        stop: "STATE_PR_REQUIRED",
        error: "STATE_PR_REQUIRED",
      });
    }
    if (!githubConfig) {
      return finish({ stop: "GITHUB_TARGET_DENIED" });
    }
    const client = new GithubClient(githubConfig);
    const ci = await pollCi(client, savedCommit, githubConfig.ciTimeoutMs);
    const publication: Publication = {
      ...stateRecord(savedPublication),
      commitSha: savedCommit,
      ciStatus: ci.status,
      ciUrl: ci.url,
    };
    await saveState({
      statePath,
      dryRun,
      identityRepository: identityRepo,
      incidentKey,
      release: typeof event.release === "string" ? event.release : "",
      stage: "ci",
      baseSha: typeof state?.baseSha === "string" ? state.baseSha : undefined,
      publication,
    });
    return finish({
      ...(typeof state?.baseSha === "string" ? { baseSha: state.baseSha } : {}),
      stop: ciStopFor(ci.status),
      publication,
      commitSha: publication.commitSha,
      ...(typeof publication.treeSha === "string" ? { treeSha: publication.treeSha } : {}),
    });
  }

  let workspace: Workspace | null = null;
  let closeModel: (() => Promise<void>) | null = null;
  try {
    try {
      workspace = await createWorkspace(repository, event);
    } catch (error) {
      if (error instanceof DomainError) {
        if (error.code === "SOURCE_REF_MISMATCH") {
          return finish({ stop: "SOURCE_REF_MISMATCH" });
        }
        return finish({
          stop: "APPLICATION_SETUP_FAILED",
          ...(error.detail ? { detail: error.detail } : {}),
        });
      }
      throw error;
    }

    const baseSha = workspace.baseSha;
    if (workspace.sourceRefMismatch) {
      return finish({ baseSha, stop: "SOURCE_REF_MISMATCH" });
    }

    const route = routeFromEvent(event);
    if (!isSupportedRoute(route)) {
      return finish({ baseSha, stop: "UNSUPPORTED_ROUTE" });
    }

    const deps = await ensureDependencies(workspace, config.timeoutMs);
    if (!deps.ok) {
      return finish({
        baseSha,
        stop: "APPLICATION_SETUP_FAILED",
        detail: deps.detail ?? "dependency installation failed",
      });
    }

    let baseline: Verification;
    try {
      baseline = await verifyApp(workspace, {
        release: workspace.baseSha,
        route,
        timeoutMs: config.timeoutMs,
      });
    } catch (error) {
      if (error instanceof DomainError) {
        if (error.code === "UNSUPPORTED_ROUTE") {
          return finish({ baseSha, stop: "UNSUPPORTED_ROUTE" });
        }
        if (error.code === "APPLICATION_SETUP_FAILED") {
          return finish({
            baseSha,
            stop: "APPLICATION_SETUP_FAILED",
            ...(error.detail ? { detail: error.detail } : {}),
          });
        }
      }
      throw error;
    }

    if (baseline.passed) {
      return finish({ baseSha, stop: "ALREADY_FIXED", baseline });
    }

    const release = typeof event.release === "string" ? event.release : "";
    let issueRef: { issueUrl: string; issueNumber: number } | null = null;
    let publication: Publication = {};
    let client: GithubClient | null = null;
    if (githubConfig) client = new GithubClient(githubConfig);

    const publishIssueIfNeeded = async (
      report: Report,
    ): Promise<{ issueUrl: string; issueNumber: number } | null> => {
      if (!hasGithub || !githubConfig || !client || dryRun) return issueRef;
      if (issueRef) return issueRef;
      const created = await client.ensureIssue(report, event.event_id);
      issueRef = created;
      publication = { ...publication, issueUrl: created.issueUrl, issueNumber: created.issueNumber };
      return created;
    };

    const modelHandle = await createBaseModelHandle(input.model);
    closeModel = modelHandle.close;
    base.mode = modelHandle.mode;
    base.model = modelHandle.modelName;

    const passBudget = newPassBudget(config.maxModelCalls);
    const investigation = await runStage({
      stage: "investigate",
      workspace,
      event,
      config,
      incidentKey,
      baseModel: modelHandle,
      passBudget,
    });

    if (investigation.stop !== "COMPLETE" || !investigation.report) {
      return finish({
        baseSha,
        stop: investigation.stop === "COMPLETE" ? "INVALID_REPORT" : investigation.stop,
        investigation,
        baseline,
      });
    }
    if (investigation.report.decision === "needs_context") {
      return finish({
        baseSha,
        stop: "NEEDS_CONTEXT",
        investigation,
        baseline,
      });
    }

    issueRef = await publishIssueIfNeeded(investigation.report);

    if (phase === "investigate") {
      const stop = issueRef ? "ISSUE_OPENED" : "INVESTIGATED";
      if (issueRef) {
        await saveState({
          statePath,
          dryRun,
          identityRepository: identityRepo,
          incidentKey,
          release,
          stage: "investigate",
          baseSha,
          publication,
        });
      }
      return finish({
        baseSha,
        stop,
        investigation,
        baseline,
        ...(issueRef ? { publication } : {}),
      });
    }

    const baselineChecks: ChecksResult = await runChecks(workspace, config.timeoutMs);
    if (!baselineChecks.passed) {
      return finish({
        baseSha,
        stop: "BASE_CHECKS_FAILED",
        investigation,
        baseline,
        baselineChecks,
        ...(issueRef ? { publication } : {}),
      });
    }

    const repair = await runStage({
      stage: "repair",
      workspace,
      event,
      config,
      incidentKey,
      baseModel: modelHandle,
      passBudget,
      externalEvidence: investigation.evidence,
      context: {
        investigation: investigation.report,
        baseline: {
          passed: baseline.passed,
          targetPassed: baseline.targetPassed,
          controlsPassed: baseline.controlsPassed,
        },
      },
    });

    if (repair.stop !== "COMPLETE" || !repair.report) {
      return finish({
        baseSha,
        stop: repair.stop === "COMPLETE" ? "INVALID_REPORT" : repair.stop,
        investigation,
        repair,
        baseline,
        baselineChecks,
        ...(issueRef ? { publication } : {}),
      });
    }
    if (repair.report.decision === "needs_context") {
      return finish({
        baseSha,
        stop: "NEEDS_CONTEXT",
        investigation,
        repair,
        baseline,
        baselineChecks,
        ...(issueRef ? { publication } : {}),
      });
    }

    const changedRecord = await changedFiles(workspace);
    const changedList = Object.keys(changedRecord).sort();
    if (changedList.length === 0) {
      return finish({
        baseSha,
        stop: "NO_CHANGE",
        investigation,
        repair,
        baseline,
        baselineChecks,
        changedFiles: changedList,
        ...(issueRef ? { publication } : {}),
      });
    }

    const testFiles = changedList.filter(
      (file) =>
        file.startsWith("tests/") &&
        /\.(test|spec)\.[cm]?[jt]sx?$/.test(file),
    );
    if (testFiles.length === 0) {
      return finish({
        baseSha,
        stop: "REGRESSION_TEST_REQUIRED",
        investigation,
        repair,
        baseline,
        baselineChecks,
        changedFiles: changedList,
        ...(issueRef ? { publication } : {}),
      });
    }

    const regression = await runRegressionOnBase(workspace, testFiles, config.timeoutMs);
    if (!regression.failedOnBase) {
      return finish({
        baseSha,
        stop: "REGRESSION_NOT_REPRODUCED",
        investigation,
        repair,
        baseline,
        baselineChecks,
        regression,
        changedFiles: changedList,
        ...(issueRef ? { publication } : {}),
      });
    }

    const checks = await runChecks(workspace, config.timeoutMs);
    if (!checks.passed) {
      return finish({
        baseSha,
        stop: "CHECKS_FAILED",
        investigation,
        repair,
        baseline,
        baselineChecks,
        regression,
        checks,
        changedFiles: changedList,
        ...(issueRef ? { publication } : {}),
      });
    }

    const commit = await commitCandidate(workspace, repairCommitMessage(incidentKey));
    const localCommitSha = commit.commitSha;
    const treeSha = commit.treeSha;
    const localResult = {
      baseSha,
      investigation,
      repair,
      baseline,
      baselineChecks,
      regression,
      checks,
      changedFiles: changedList,
      patch: commit.patch,
      localCommitSha,
      treeSha,
      ...(issueRef ? { publication } : {}),
    };

    const verification = await verifyApp(workspace, {
      release: localCommitSha,
      route,
      timeoutMs: config.timeoutMs,
    });
    if (!verification.passed || verification.release !== localCommitSha) {
      return finish({
        ...localResult,
        stop: "VERIFICATION_FAILED",
        verification,
      });
    }

    if (dryRun) {
      return finish({
        ...localResult,
        stop: "DRY_RUN",
        verification,
      });
    }

    if (!hasGithub) {
      await saveState({
        statePath,
        dryRun,
        identityRepository: identityRepo,
        incidentKey,
        release,
        stage: "repair",
        baseSha,
        publication,
      });
      return finish({
        ...localResult,
        stop: "VERIFIED_LOCAL",
        verification,
      });
    }

    const publishedIssue = issueRef;
    if (!githubConfig || !client || !publishedIssue) {
      return finish({
        ...localResult,
        stop: "GITHUB_TARGET_DENIED",
        verification,
      });
    }

    const files = await trackedFilesAtHead(workspace, localCommitSha);
    const treeAtCommit = await readTreeSha(workspace, localCommitSha);
    if (treeAtCommit !== treeSha) {
      return finish({
        ...localResult,
        stop: "VERIFICATION_FAILED",
        verification,
      });
    }

    const pr = await publishPr({
      client,
      files,
      baseSha,
      localTreeSha: treeSha,
      incidentKey,
      issueNumber: publishedIssue.issueNumber,
      issueUrl: publishedIssue.issueUrl,
      report: repair.report,
      regressionOutput: regression.output,
      checksOutput: checks.output,
      verificationPassed: verification.passed,
    });
    const ci = await pollCi(client, pr.commitSha, githubConfig.ciTimeoutMs);
    publication = {
      issueUrl: publishedIssue.issueUrl,
      issueNumber: publishedIssue.issueNumber,
      prUrl: pr.prUrl,
      prNumber: pr.prNumber,
      commitSha: pr.commitSha,
      treeSha: pr.treeSha,
      branch: pr.branch,
      ciStatus: ci.status,
      ciUrl: ci.url,
    };
    await saveState({
      statePath,
      dryRun,
      identityRepository: identityRepo,
      incidentKey,
      release,
      stage: "repair",
      baseSha,
      publication,
    });
    return finish({
      ...localResult,
      stop: ciStopFor(ci.status),
      verification,
      publication,
      commitSha: publication.commitSha,
      treeSha: publication.treeSha,
    });
  } finally {
    if (closeModel) {
      try {
        await closeModel();
      } catch {
        // Ignore provider shutdown failures.
      }
    }
    if (workspace) await cleanupWorkspace(workspace);
  }
}
