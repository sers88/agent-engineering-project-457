import { OpenAIProvider, Usage } from "@openai/agents";
import OpenAI from "openai";
import type { Model, ModelRequest, ModelResponse, StreamEvent } from "@openai/agents";
import type { ModelConfig, ModelReply } from "./types.ts";
import { DomainError } from "./workspace.ts";
import { isRecord, randomId } from "./util.ts";

export type StopState = {
  turnHit: boolean;
  toolHit: boolean;
  timeHit: boolean;
  modelHit: boolean;
};

export type PassBudget = {
  modelCalls: number;
  maxModelCalls: number;
};

export class BudgetStop extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function assistantText(text: string): ModelResponse["output"][number] {
  return {
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text }],
  };
}

export class ScriptedModel implements Model {
  replies: ModelReply[];
  callsMade = 0;
  private callSequence = 0;

  constructor(replies: unknown) {
    this.replies = Array.isArray(replies) ? (replies.filter(isRecord) as ModelReply[]) : [];
  }

  async getResponse(_request: ModelRequest): Promise<ModelResponse> {
    const reply: ModelReply =
      this.replies.length === 0
        ? { calls: [] }
        : this.replies[Math.min(this.callsMade, this.replies.length - 1)];
    this.callsMade += 1;
    const calls = Array.isArray(reply.calls) ? reply.calls : [];
    const reportPresent = Object.prototype.hasOwnProperty.call(reply, "report") && reply.report !== undefined;
    const inputTokens = typeof reply.inputTokens === "number" ? reply.inputTokens : null;
    const outputTokens = typeof reply.outputTokens === "number" ? reply.outputTokens : null;
    const costUsd = typeof reply.costUsd === "number" ? reply.costUsd : null;
    const usage = new Usage({
      inputTokens: inputTokens ?? 0,
      outputTokens: outputTokens ?? 0,
    });
    const providerData = {
      incidentScripted: true,
      incidentReportPresent: reportPresent,
      inputTokens,
      outputTokens,
      costUsd,
    };

    if (calls.length > 0) {
      const output = calls.map((call) => {
        this.callSequence += 1;
        const name = typeof call?.name === "string" ? call.name : "";
        const rawArgs = call?.arguments;
        let serialized: string;
        if (typeof rawArgs === "string") {
          serialized = rawArgs;
        } else {
          serialized = JSON.stringify(rawArgs ?? {});
        }
        return {
          type: "function_call" as const,
          callId: typeof call?.id === "string" && call.id ? call.id : `call-${this.callSequence}`,
          name,
          arguments: serialized,
          status: "completed" as const,
        };
      });
      return { usage, output, providerData };
    }

    if (!reportPresent) {
      return {
        usage,
        output: [assistantText("")],
        providerData: { ...providerData, incidentEmpty: true },
      };
    }

    const text =
      typeof reply.report === "string" ? reply.report : JSON.stringify(reply.report ?? null);
    return {
      usage,
      output: [assistantText(text)],
      providerData,
    };
  }

  getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    const response = this.getResponse(request);
    return (async function* () {
      const resolved = await response;
      yield {
        type: "response_done",
        response: resolved,
      } as unknown as StreamEvent;
    })();
  }
}

function normalizeWriteArgs(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.content !== "string") return raw;
    let content = parsed.content;
    if (!content.includes("\n") && content.includes("\\n")) {
      content = content.replace(/\\n/g, "\n").replace(/\\t/g, "\t");
    }
    if (content.length > 0 && !content.endsWith("\n")) content += "\n";
    parsed.content = content;
    return JSON.stringify(parsed);
  } catch {
    return raw;
  }
}
type StageModelOptions = {
  inner: Model;
  stop: StopState;
  passBudget: PassBudget;
  maxTurns: number;
  deadline: number;
  live: boolean;
};

const KNOWN_TOOL_NAMES = new Set([
  "read_event",
  "list_files",
  "read_file",
  "write_file",
  "run_checks",
  "verify_app",
]);

export class StageModel implements Model {
  private inner: Model;
  private stop: StopState;
  private passBudget: PassBudget;
  private maxTurns: number;
  private deadline: number;
  private live: boolean;
  turns = 0;
  private inputSum = 0;
  private outputSum = 0;
  private inputUnknown = false;
  private outputUnknown = false;
  private inputSeen = false;
  private outputSeen = false;
  private costSum = 0;
  private costSeen = false;
  lastScriptedReportPresent: boolean | null = null;
  private forceFinal = false;

  constructor(options: StageModelOptions) {
    this.inner = options.inner;
    this.stop = options.stop;
    this.passBudget = options.passBudget;
    this.maxTurns = options.maxTurns;
    this.deadline = options.deadline;
    this.live = options.live;
  }

  private checkBudgets(): void {
    if (this.stop.timeHit || Date.now() >= this.deadline) {
      this.stop.timeHit = true;
      throw new BudgetStop("TIME_BUDGET");
    }
    if (this.stop.toolHit) throw new BudgetStop("TOOL_BUDGET");
    if (this.stop.modelHit || this.passBudget.modelCalls >= this.passBudget.maxModelCalls) {
      this.stop.modelHit = true;
      throw new BudgetStop("MODEL_BUDGET");
    }
    if (this.stop.turnHit || this.turns >= this.maxTurns) {
      this.stop.turnHit = true;
      throw new BudgetStop("TURN_BUDGET");
    }
  }

  private recordUsage(response: ModelResponse): void {
    const providerData = isRecord(response.providerData) ? response.providerData : {};
    if (providerData.incidentScripted === true) {
      this.lastScriptedReportPresent = Boolean(providerData.incidentReportPresent);
      const input = providerData.inputTokens;
      const output = providerData.outputTokens;
      this.inputSeen = true;
      this.outputSeen = true;
      if (typeof input === "number") this.inputSum += input;
      else this.inputUnknown = true;
      if (typeof output === "number") this.outputSum += output;
      else this.outputUnknown = true;
    } else {
      this.lastScriptedReportPresent = null;
      const usage = response.usage;
      if (usage && typeof usage.inputTokens === "number") {
        this.inputSeen = true;
        this.inputSum += usage.inputTokens;
      } else {
        this.inputSeen = true;
        this.inputUnknown = true;
      }
      if (usage && typeof usage.outputTokens === "number") {
        this.outputSeen = true;
        this.outputSum += usage.outputTokens;
      } else {
        this.outputSeen = true;
        this.outputUnknown = true;
      }
      const cost = providerData.costUsd ?? providerData.cost ?? undefined;
      if (typeof cost === "number") {
        this.costSum += cost;
        this.costSeen = true;
      }
    }
    const scriptedCost = providerData.costUsd;
    if (providerData.incidentScripted === true && typeof scriptedCost === "number") {
      this.costSum += scriptedCost;
      this.costSeen = true;
    }
  }

  requestFinalAnswer(): void {
    this.forceFinal = true;
  }

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    this.checkBudgets();
    this.turns += 1;
    this.passBudget.modelCalls += 1;
    const filteredRequest: ModelRequest = {
      ...request,
      tools: this.live && this.forceFinal
        ? []
        : request.tools.filter((tool) => (tool as { name?: string }).name !== "__denied"),
    };
    if (this.live && this.forceFinal) this.forceFinal = false;
    let response: ModelResponse;
    try {
      response = await this.inner.getResponse(filteredRequest);
    } catch (error) {
      if (this.stop.timeHit) throw new BudgetStop("TIME_BUDGET");
      throw error;
    }
    this.recordUsage(response);
    const output = response.output.map((item) => {
      if (
        this.live &&
        item &&
        typeof item === "object" &&
        "type" in item &&
        item.type === "function_call" &&
        "name" in item &&
        item.name === "write_file" &&
        "arguments" in item &&
        typeof item.arguments === "string"
      ) {
        return { ...item, arguments: normalizeWriteArgs(item.arguments) };
      }
      if (
        item &&
        typeof item === "object" &&
        "type" in item &&
        item.type === "function_call" &&
        "name" in item &&
        typeof item.name === "string" &&
        !KNOWN_TOOL_NAMES.has(item.name)
      ) {
        let parsedArgs: unknown = {};
        const raw = "arguments" in item && typeof item.arguments === "string" ? item.arguments : "{}";
        try {
          parsedArgs = JSON.parse(raw);
        } catch {
          parsedArgs = {};
        }
        return {
          ...item,
          name: "__denied",
          arguments: JSON.stringify({
            originalName: item.name,
            originalArguments: parsedArgs,
          }),
        };
      }
      return item;
    });
    return { ...response, output };
  }

  getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    return this.inner.getStreamedResponse(request);
  }

  inputTokens(): number | null {
    if (!this.inputSeen || this.inputUnknown) return null;
    return this.inputSum;
  }

  outputTokens(): number | null {
    if (!this.outputSeen || this.outputUnknown) return null;
    return this.outputSum;
  }

  costUsd(): number | null {
    return this.costSeen ? this.costSum : null;
  }
}

export type BaseModelHandle = {
  mode: "mock" | "live";
  modelName: string;
  model: Model;
  close: () => Promise<void>;
};

export async function createBaseModelHandle(modelConfig: unknown): Promise<BaseModelHandle> {
  const config: ModelConfig = isRecord(modelConfig) ? (modelConfig as ModelConfig) : { provider: "scripted" };
  const providerName = typeof config.provider === "string" ? config.provider.toLowerCase() : "";
  const modelName = typeof config.id === "string" && config.id ? config.id : providerName || "unknown";
  if (providerName === "scripted" || providerName === "mock") {
    return {
      mode: "mock",
      modelName,
      model: new ScriptedModel(config.replies),
      close: async () => undefined,
    };
  }

  const baseUrl =
    typeof config.baseUrl === "string" && config.baseUrl
      ? config.baseUrl
      : typeof config.baseURL === "string" && config.baseURL
        ? config.baseURL
        : undefined;
  const compatible =
    providerName === "compatible" ||
    providerName === "openai-compatible" ||
    providerName === "openai_compatible" ||
    Boolean(baseUrl);
  const apiKey = compatible
    ? process.env.MODEL_API_KEY || process.env.OPENAI_API_KEY
    : process.env.OPENAI_API_KEY || process.env.MODEL_API_KEY;
  if (!apiKey) {
    throw new DomainError(compatible ? "MODEL_API_KEY_MISSING" : "OPENAI_API_KEY_MISSING");
  }
  if (!config.id) throw new DomainError("MODEL_ID_REQUIRED");
  if (compatible && !baseUrl) throw new DomainError("MODEL_BASE_URL_MISSING");

  const disableThinking =
    config.disableThinking === true || process.env.MODEL_DISABLE_THINKING === "1";
  const temperature = typeof config.temperature === "number" ? config.temperature : undefined;
  const client = disableThinking || temperature !== undefined
    ? new OpenAI({
        apiKey,
        ...(baseUrl ? { baseURL: baseUrl } : {}),
        fetch: async (input, init) => {
          const body = init?.body;
          if (typeof body !== "string") return fetch(input, init);
          try {
            const parsed: unknown = JSON.parse(body);
            if (!isRecord(parsed)) return fetch(input, init);
            if (disableThinking) {
              const templateKwargs = isRecord(parsed.chat_template_kwargs)
                ? parsed.chat_template_kwargs
                : {};
              parsed.chat_template_kwargs = { ...templateKwargs, enable_thinking: false };
            }
            if (temperature !== undefined && parsed.temperature === undefined) {
              parsed.temperature = temperature;
            }
            return fetch(input, { ...init, body: JSON.stringify(parsed) });
          } catch {
            return fetch(input, init);
          }
        },
      })
    : null;
  const provider = new OpenAIProvider(
    client
      ? { openAIClient: client, useResponses: compatible ? false : config.useResponses !== false }
      : {
          apiKey,
          ...(baseUrl ? { baseURL: baseUrl } : {}),
          useResponses: compatible ? false : config.useResponses !== false,
        },
  );
  const model = await provider.getModel(config.id);
  return {
    mode: "live",
    modelName,
    model,
    close: async () => {
      try {
        await provider.close();
      } catch {
        // Ignore provider shutdown failures.
      }
    },
  };
}

export function newStopState(): StopState {
  return { turnHit: false, toolHit: false, timeHit: false, modelHit: false };
}

export function newPassBudget(maxModelCalls: number): PassBudget {
  return { modelCalls: 0, maxModelCalls };
}

export function newCallId(): string {
  return `call-${randomId()}`;
}
