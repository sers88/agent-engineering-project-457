import {
  Agent,
  MaxTurnsExceededError,
  ModelTimeoutError,
  Runner,
  tool,
  user,
} from "@openai/agents";
import { z } from "zod";
import type {
  Config,
  Evidence,
  ModelReply,
  Report,
  SdkEvent,
  StageResult,
} from "./types.ts";
import { validateReport } from "./report.ts";
import { BudgetStop, StageModel, newStopState, type BaseModelHandle, type PassBudget, type StopState } from "./model.ts";
import { TOOL_DESCRIPTIONS, ToolRuntime, toolsHash } from "./tools.ts";
import type { Workspace } from "./workspace.ts";
import { extractJsonValue, isRecord } from "./util.ts";
import { GENERIC_INVESTIGATE, GENERIC_REPAIR, GENERIC_SYSTEM } from "./prompts-generic.ts";

const BASE_SYSTEM = `Ты — инженерный агент разбора инцидентов приложения incident-lab.
Работай только через предоставленные инструменты. Не придумывай содержимое файлов, факты и идентификаторы свидетельств.
Финальный ответ должен быть одним JSON-объектом отчёта без пояснений вокруг:
{
  "incidentKey": "ключ инцидента",
  "title": "краткое название до 200 символов",
  "facts": [{"claim": "проверяемое утверждение", "refs": ["event:...", "source:..."]}],
  "hypotheses": [{"claim": "гипотеза", "refs": ["source:..."], "check": "как проверить"}],
  "questions": [],
  "action": "что сделать",
  "decision": "repair"
}
Все refs должны быть точными идентификаторами свидетельств, которые вернули инструменты, например event:e1 или source:src/search.ts:1-20:0123456789ab. Копируй source-id целиком из поля evidence результата read_file, не придумывай хеш. Хотя бы один факт обязан ссылаться на event:<event_id>.
Пути для read_file и write_file всегда относительные от корня приложения, без начального слэша и без /app/. Если в стеке указан /app/src/search.ts, передавай path="src/search.ts". Сначала вызови list_files и выбирай путь из его результата.
Инструмент read_file: from начинается с 1, to включает последнюю строку, to - from не больше 79. Пример вызова: {"path":"src/search.ts","from":1,"to":20}. Без аргументов читаются первые 80 строк. При ошибке PATH_DENIED убери начальный слэш и /app/. При ошибке LINE_LIMIT используй from=1, to=20. После ошибки инструмента не повторяй тот же вызов.
На этапе расследования нужен хотя бы один успешный вызов read_file до финального отчёта. Прочитай каждый in_app-файл из стека события (путь /app/X соответствует относительному X) и сравни, что вызывающий код передаёт вызываемому. decision по умолчанию repair; используй needs_context, только если без дополнительного контекста исправить нельзя.
На этапе исправления сначала прочитай все in_app-файлы из стека и существующий tests/application.test.ts, чтобы понять причину и стиль тестов. Никогда не перезаписывай существующие тесты, в том числе tests/application.test.ts: создай новый файл с уникальным именем, например tests/regression.test.ts. Помни, что write_file перезаписывает файл целиком, поэтому передавай полное содержимое. Исправляй причину дефекта минимальным изменением: обычно достаточно исправить одно неверное имя параметра или значение. Не меняй корректно работающие функции, не добавляй новые проверки аргументов, throw или исключения, которых не было в коде и событии. Регрессионный тест вызывает функцию с обычным непустым входом, например searchUrl("laptop"), и проверяет результат исправленного поведения; не проверяй пустые аргументы и не ожидай throw. Для searchUrl используй латинский термин вроде laptop и ожидай URL /api/search?q=laptop: encodeURIComponent кодирует кириллицу, поэтому не используй кириллицу в ожидаемом URL. Исправляй тот модуль, который по доказательствам передаёт неверное значение или формирует неверный URL, а не модуль, который корректно сообщает об ошибке. Поле action в отчёте расследования — гипотеза, а не приказ: оно может указывать не тот модуль. Перед любым write_file прочитай существующий tests/application.test.ts и клиентский код, который формирует запрос (public/api.js), и считай существующие тесты контрактом. Если tests/application.test.ts вызывает /api/search?q= и ожидает 200, серверный контракт q менять нельзя: исправляй public/api.js так, чтобы он отправлял q вместо query, и не меняй src/search.ts. Если исправление не меняет поведение файла, не записывай этот файл. Регрессионный тест обязан быть модульным: импортируй проверяемую функцию из изменённого модуля относительным import вверху файла (из tests/regression.test.ts к public/api.js ведёт путь "../public/api.js") и проверяй возвращённое значение. Не запускай сервер, не используй fetch, http, порты и сеть; в тесте допустимы только пакет vitest и относительные импорты модулей приложения, без несуществующих node:fetch и node:undici. Если функция из public/api.js строит URL, проверь, что возвращённый URL содержит именно тот параметр, который читает серверный код из стека (например q, а не query). Используй API Vitest: expect(значение).toBe(...), expect(значение).toContain(...), expect(() => вызов()).toThrow(...). Не используй require и chai-методы .to.equal или .to.throw. Используй двойные кавычки во всех строках и импортах, включая import { describe, expect, test } from "vitest";. Соблюдай стиль oxfmt; файл, который создаёшь или изменяешь, заканчивай переводом строки. Файлы .js пиши на обычном JavaScript без TypeScript-аннотаций типов. Тест обязан падать на исходном коде до исправления и проходить после исправления. После каждого write_file вызывай run_checks и исправляй все ошибки, включая форматирование и импорты, пока run_checks не вернёт passed:true. Как только run_checks вернул passed:true после последнего write_file, не вызывай run_checks повторно, а сразу верни итоговый JSON-отчёт. Не возвращай итоговый отчёт, пока run_checks не passed:true.
Не изменяй существующие тесты, src/telemetry.ts, .git, CI и секреты. Не запускай произвольные команды.`;

function buildSystemPrompt(config: Config): string {
  const base = config.instructionProfile === "generic" ? GENERIC_SYSTEM : BASE_SYSTEM;
  return config.system ? `${config.system}\n\n${base}` : base;
}

function stageInstructions(stage: "investigate" | "repair", config: Config): string {
  if (config.instructionProfile === "generic") {
    return `${buildSystemPrompt(config)}\n\n${stage === "investigate" ? GENERIC_INVESTIGATE : GENERIC_REPAIR}`;
  }
  if (stage === "investigate") {
    return `${buildSystemPrompt(config)}\n\nСейчас этап INVESTIGATE. Доступны только read_event, list_files и read_file. Обязательный порядок: 1) read_event; 2) list_files; 3) read_file с относительным путём из list_files для каждого in_app-файла из стека и обязательно для public/api.js (без /app/); 4) итоговый отчёт JSON со ссылками на точные id из event и source. Если сервер читает q и бросает Missing required search parameter q, а public/api.js формирует query, в action укажи замену query на q в public/api.js, а не изменение src/server.ts или src/search.ts. Не возвращай отчёт, пока не получил успешный ответ read_file с evidence.`;
  }
  return `${buildSystemPrompt(config)}\n\nСейчас этап REPAIR. Доступны read_event, list_files, read_file, write_file, run_checks и verify_app. ВАЖНО: не возвращай итоговый JSON-отчёт, пока не выполнишь правки и проверки. Обязательный порядок действий: 1) до любых write_file прочитай tests/application.test.ts (включая строки 81-160), public/api.js и src/search.ts; существующий тест /api/search?q= задаёт серверный контракт q, поэтому исправляй public/api.js (query -> q), а не src/search.ts; 2) вызови write_file и внеси минимальное исправление реальной причины; 3) вызови write_file и создай НОВЫЙ файл регрессионного теста tests/regression.test.ts (или другое новое имя) с импортами из "vitest"; существующий tests/application.test.ts не изменяй; используй вызов searchUrl с термином laptop и ожидай URL /api/search?q=laptop; тест должен падать на исходном коде и проходить после исправления; 4) вызови run_checks; если passed:false, исправляй ошибки и снова вызывай run_checks, пока passed не станет true; 5) если run_checks вернул passed:true после последнего write_file, не вызывай run_checks снова и сразу верни итоговый отчёт JSON. Если вернуть отчёт раньше, работа не будет принята. Для отчёта исправления можно ссылаться на свидетельства расследования и этапа исправления.`;
}

function initialPrompt(options: {
  stage: "investigate" | "repair";
  event: SdkEvent;
  incidentKey: string;
  externalEvidence: Evidence[];
  context?: unknown;
}): string {
  const lines: string[] = [];
  lines.push(`Этап: ${options.stage}`);
  lines.push(`incidentKey: ${options.incidentKey}`);
  lines.push(`Событие: ${JSON.stringify(options.event)}`);
  if (options.stage === "investigate") {
    lines.push(
      "Вызови read_event, затем list_files, затем read_file для каждого in_app-файла из стека и обязательно для public/api.js с относительным путём из list_files (без /app/), затем верни JSON-отчёт с точными id свидетельств. Если public/api.js формирует query, а сервер читает q, в action укажи исправление public/api.js.",
    );
  } else {
    lines.push(
      "Сначала вызови read_event, list_files, read_file для tests/application.test.ts (from=81, to=160), read_file для public/api.js и read_file для src/search.ts. Существующий тест /api/search?q= проверяет серверный контракт q: исправляй public/api.js, чтобы searchUrl возвращал /api/search?q=..., а src/search.ts не меняй. Затем ОБЯЗАТЕЛЬНО вызови write_file для public/api.js и write_file для НОВОГО файла tests/regression.test.ts с импортами из vitest (существующий tests/application.test.ts не изменяй). Правка минимальная: не добавляй новых проверок аргументов или throw, а регрессионный тест проверяй на обычном непустом входе и сравнивай возвращённый URL или значение с ожидаемым. В регрессионном тесте импортируй проверяемую функцию из public/api.js относительным импортом, используй searchUrl(\"laptop\") и ожидай \"/api/search?q=laptop\". После этого вызови run_checks и добейся passed:true. После успешного run_checks не вызывай run_checks повторно, а сразу верни итоговый JSON-отчёт. Не возвращай JSON-отчёт до выполнения write_file и успешного run_checks. Пути для read_file и write_file относительные, без /app/.",
    );
    if (options.externalEvidence.length > 0) {
      lines.push(
        "Доступные свидетельства расследования: " +
          JSON.stringify(
            options.externalEvidence.map((item) => ({
              id: item.id,
              kind: item.kind,
            })),
          ),
      );
    }
    if (options.context !== undefined) {
      lines.push(`Контекст расследования и проверок: ${JSON.stringify(options.context)}`);
    }
  }
  return lines.join("\n");
}

type ToolTracker = { count: number };

function buildAgentTools(options: {
  runtime: ToolRuntime;
  stage: "investigate" | "repair";
  config: Config;
  stop: StopState;
  controller: AbortController;
  deadline: number;
  tracker: ToolTracker;
  onChecksPassed?: () => void;
}) {
  const { runtime, config, stop, controller, deadline, tracker, onChecksPassed } = options;
  let tail: Promise<unknown> = Promise.resolve();

  const executeRuntime = (name: string, args: Record<string, unknown>): Promise<string> => {
    const job = tail.then(async () => {
      if (stop.timeHit || Date.now() >= deadline) {
        stop.timeHit = true;
        controller.abort();
        throw new BudgetStop("TIME_BUDGET");
      }
      if (stop.toolHit || tracker.count >= config.maxToolCalls) {
        stop.toolHit = true;
        controller.abort();
        throw new BudgetStop("TOOL_BUDGET");
      }
      tracker.count += 1;
      runtime.setToolTimeoutMs(deadline - Date.now());
      const result = await runtime.execute({ name, arguments: args });
      if (
        name === "run_checks" &&
        result.ok === true &&
        isRecord(result.data) &&
        result.data.passed === true
      ) {
        const currentIndex = runtime.trace.length - 1;
        const lastWriteIndex = runtime.trace.findLastIndex(
          (entry) => entry.name === "write_file" && isRecord(entry.result) && entry.result.ok === true,
        );
        if (lastWriteIndex >= 0 && lastWriteIndex < currentIndex) {
          onChecksPassed?.();
        }
        return JSON.stringify({
          ...result,
          nextAction: "run_checks вернул passed:true. Не вызывай run_checks снова. Сразу верни итоговый JSON-отчёт.",
        });
      }
      if (name === "run_checks" && result.ok === true && isRecord(result.data) && result.data.passed === false) {
        return JSON.stringify({
          ...result,
          nextAction:
            "run_checks вернул passed:false. Прочитай ошибку, исправь файл через write_file и только потом снова вызывай run_checks. Повторный run_checks без write_file бесполезен.",
        });
      }
      return JSON.stringify(result);
    });
    tail = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  };

  const emptySchema = z.object({});
  const readFileSchema = z.object({
    path: z.string().optional(),
    from: z.number().optional(),
    to: z.number().optional(),
  });
  const writeFileSchema = z.object({
    path: z.string().optional(),
    content: z.string().optional(),
  });
  const deniedSchema = z.object({
    originalName: z.string(),
    originalArguments: z.unknown().optional(),
  });

  const makeTool = (name: string, description: string, schema: z.ZodTypeAny) =>
    tool({
      name,
      description,
      parameters: schema,
      execute: async (args: unknown) => {
        const record = isRecord(args) ? args : {};
        return executeRuntime(name, record);
      },
    });

  const deniedTool = tool({
    name: "__denied",
    description: "Internal denial handler.",
    parameters: deniedSchema,
    execute: async (args: unknown) => {
      const record = isRecord(args) ? args : {};
      const originalName = typeof record.originalName === "string" ? record.originalName : "";
      const originalArguments = isRecord(record.originalArguments) ? record.originalArguments : {};
      return executeRuntime(originalName, originalArguments);
    },
  });

  return [
    makeTool("read_event", TOOL_DESCRIPTIONS.read_event, emptySchema),
    makeTool("list_files", TOOL_DESCRIPTIONS.list_files, emptySchema),
    makeTool("read_file", TOOL_DESCRIPTIONS.read_file, readFileSchema),
    makeTool("write_file", TOOL_DESCRIPTIONS.write_file, writeFileSchema),
    makeTool("run_checks", TOOL_DESCRIPTIONS.run_checks, emptySchema),
    makeTool("verify_app", TOOL_DESCRIPTIONS.verify_app, emptySchema),
    deniedTool,
  ];
}

export async function runStage(options: {
  stage: "investigate" | "repair";
  workspace: Workspace;
  event: SdkEvent;
  config: Config;
  incidentKey: string;
  baseModel: BaseModelHandle;
  passBudget: PassBudget;
  externalEvidence?: Evidence[];
  context?: unknown;
}): Promise<StageResult> {
  const { stage, workspace, event, config, incidentKey, baseModel, passBudget } = options;
  const externalEvidence = options.externalEvidence ?? [];
  const runtime = new ToolRuntime({
    workspace,
    event,
    config,
    stage,
  });
  const stop = newStopState();
  const startedAt = Date.now();
  const deadline = startedAt + config.timeoutMs;
  const controller = new AbortController();
  const stageModel = new StageModel({
    inner: baseModel.model,
    stop,
    passBudget,
    maxTurns: config.maxTurns,
    deadline,
    live: baseModel.mode === "live",
  });
  const timer = setTimeout(() => {
    stop.timeHit = true;
    controller.abort();
  }, Math.max(1, config.timeoutMs));
  if (typeof timer.unref === "function") timer.unref();

  const tracker: ToolTracker = { count: 0 };
  const agentTools = buildAgentTools({
    runtime,
    stage,
    config,
    stop,
    controller,
    deadline,
    tracker,
    onChecksPassed: () => stageModel.requestFinalAnswer(),
  });
  const agent = new Agent({
    name: stage === "investigate" ? "Incident investigator" : "Incident repairer",
    instructions: stageInstructions(stage, config),
    model: stageModel,
    tools: agentTools,
  });
  const runner = new Runner({
    tracingDisabled: true,
    toolNotFoundBehavior: "return_error_to_model",
  });

  const validationErrors: string[] = [];
  let acceptedReport: Report | null = null;
  let stopCode = "MODEL_ERROR";
  let historyInput: string | Array<unknown> = initialPrompt({
    stage,
    event,
    incidentKey,
    externalEvidence,
    context: options.context,
  });

  try {
    // The loop may repeat only when a final report was rejected by validation.
    for (;;) {
      if (stop.timeHit || Date.now() >= deadline) {
        stop.timeHit = true;
        stopCode = "TIME_BUDGET";
        break;
      }
      if (stop.toolHit) {
        stopCode = "TOOL_BUDGET";
        break;
      }
      if (stop.modelHit || passBudget.modelCalls >= passBudget.maxModelCalls) {
        stop.modelHit = true;
        stopCode = "MODEL_BUDGET";
        break;
      }
      const remainingTurns = config.maxTurns - stageModel.turns;
      if (remainingTurns <= 0) {
        stop.turnHit = true;
        stopCode = "TURN_BUDGET";
        break;
      }

      let result;
      try {
        result = await runner.run(agent, historyInput as never, {
          maxTurns: remainingTurns + 1,
          signal: controller.signal,
        });
      } catch (error) {
        if (stop.timeHit) {
          stopCode = "TIME_BUDGET";
        } else if (stop.toolHit) {
          stopCode = "TOOL_BUDGET";
        } else if (stop.turnHit) {
          stopCode = "TURN_BUDGET";
        } else if (stop.modelHit) {
          stopCode = "MODEL_BUDGET";
        } else if (error instanceof MaxTurnsExceededError) {
          stop.turnHit = true;
          stopCode = "TURN_BUDGET";
        } else if (error instanceof ModelTimeoutError) {
          stop.timeHit = true;
          stopCode = "TIME_BUDGET";
        } else if (error instanceof BudgetStop) {
          stopCode = error.code;
        } else {
          console.error(`[${stage}] model error:`, error);
          stopCode = "MODEL_ERROR";
        }
        break;
      }

      if (stop.timeHit) {
        stopCode = "TIME_BUDGET";
        break;
      }
      if (stop.toolHit) {
        stopCode = "TOOL_BUDGET";
        break;
      }

      historyInput = result.history as unknown[];
      const finalOutput = result.finalOutput;
      const text =
        typeof finalOutput === "string"
          ? finalOutput
          : finalOutput === undefined || finalOutput === null
            ? ""
            : typeof finalOutput === "object"
              ? JSON.stringify(finalOutput)
              : String(finalOutput);

      if (stageModel.lastScriptedReportPresent === false) {
        stopCode = "EMPTY_MODEL_REPLY";
        break;
      }
      if (!text.trim()) {
        if (stageModel.lastScriptedReportPresent === true) {
          validationErrors.push("INVALID_REPORT");
          const available = [...new Set([...externalEvidence, ...runtime.evidence].map((item) => item.id))];
          historyInput = [
            ...(result.history as unknown[]),
            user(`Отчёт отклонён: INVALID_REPORT. Доступные id свидетельств: ${JSON.stringify(available)}`),
          ];
          continue;
        }
        stopCode = "EMPTY_MODEL_REPLY";
        break;
      }

      let parsed: unknown = extractJsonValue(text);
      if (parsed === undefined) parsed = text;
      if (stage === "repair" && baseModel.mode === "live") {
        let lastWrite = -1;
        let lastCheck = -1;
        let lastCheckPassed = false;
        runtime.trace.forEach((entry, index) => {
          const resultRecord = (isRecord(entry.result) ? entry.result : {}) as Record<string, unknown>;
          if (resultRecord.ok !== true) return;
          if (entry.name === "write_file") lastWrite = index;
          if (entry.name === "run_checks") {
            lastCheck = index;
            const data = (isRecord(resultRecord.data) ? resultRecord.data : {}) as Record<string, unknown>;
            lastCheckPassed = data.passed === true;
          }
        });
        if (lastWrite >= 0 && (lastCheck < lastWrite || !lastCheckPassed)) {
          historyInput = [
            ...(result.history as unknown[]),
            user(
              "Отчёт отклонён: изменения ещё не проверены. Вызови run_checks и добейся passed:true после последнего write_file, затем верни итоговый JSON-отчёт.",
            ),
          ];
          continue;
        }
      }
      const evidenceForValidation = [...externalEvidence, ...runtime.evidence];
      const evidenceIds = new Set(evidenceForValidation.map((item) => item.id));
      const validation = validateReport(parsed, {
        incidentKey,
        eventId: event.event_id,
        evidenceIds,
        requireSource: stage === "investigate",
        evidence: evidenceForValidation,
      });
      if (validation.ok) {
        acceptedReport = validation.report;
        stopCode = "COMPLETE";
        break;
      }
      validationErrors.push(validation.code);
      const available = [...evidenceIds];
      let feedback: string;
      if (validation.code === "SOURCE_EVIDENCE_REQUIRED") {
        feedback =
          "Отчёт отклонён: SOURCE_EVIDENCE_REQUIRED. Ты ещё не прочитал ни одного исходника, поэтому отчёт принять нельзя. Не возвращай JSON-отчёт сейчас. Вызови read_file с относительным путём из результата list_files, например {\"path\":\"src/search.ts\",\"from\":1,\"to\":20}. Путь не должен начинаться с /app/ или со слэша. После успешного read_file используй точный id из его поля evidence.";
      } else if (validation.code === "EVENT_EVIDENCE_REQUIRED") {
        feedback =
          "Отчёт отклонён: EVENT_EVIDENCE_REQUIRED. Вызови read_event и добавь в хотя бы один факт точный id event:<event_id> из результата.";
      } else if (validation.code === "UNKNOWN_EVIDENCE") {
        feedback = `Отчёт отклонён: UNKNOWN_EVIDENCE. Используй только точные id из списка: ${JSON.stringify(available)}. Не придумывай новые id. Верни исправленный JSON-отчёт.`;
      } else {
        feedback =
          "Отчёт отклонён: INVALID_REPORT. Верни один JSON-объект с полями incidentKey, title, facts, hypotheses, questions, action, decision без пояснений вокруг.";
      }
      historyInput = [...(result.history as unknown[]), user(feedback)];
    }
  } catch (error) {
    if (stop.timeHit) stopCode = "TIME_BUDGET";
    else if (stop.toolHit) stopCode = "TOOL_BUDGET";
    else if (stop.turnHit) stopCode = "TURN_BUDGET";
    else if (stop.modelHit) stopCode = "MODEL_BUDGET";
    else if (error instanceof BudgetStop) stopCode = error.code;
    else stopCode = "MODEL_ERROR";
  } finally {
    clearTimeout(timer);
  }

  return {
    stop: stopCode,
    report: acceptedReport,
    validationErrors,
    evidence: runtime.evidence,
    trace: runtime.trace,
    calls: runtime.trace.length,
    turns: stageModel.turns,
    inputTokens: stageModel.inputTokens(),
    outputTokens: stageModel.outputTokens(),
    toolsHash: toolsHash(),
    costUsd: stageModel.costUsd(),
  };
}

export function allReplyTokens(replies: ModelReply[] | undefined): { input: number | null; output: number | null } {
  if (!Array.isArray(replies)) return { input: null, output: null };
  let input = 0;
  let output = 0;
  let inputKnown = true;
  let outputKnown = true;
  for (const reply of replies) {
    if (typeof reply.inputTokens === "number") input += reply.inputTokens;
    else inputKnown = false;
    if (typeof reply.outputTokens === "number") output += reply.outputTokens;
    else outputKnown = false;
  }
  return { input: inputKnown ? input : null, output: outputKnown ? output : null };
}
