/**
 * OllamaProvider — the INITIAL local ModelProvider (Phase 1).
 *
 * Talks to Ollama's HTTP API (`POST /api/chat`, `stream: false`, optional
 * `tools`). Everything Ollama-specific stays in this file; the runtime only
 * sees the `ModelProvider` interface. `fetch` is injectable for hermetic tests.
 */

import type { JsonValue } from "../../core/types.js";
import {
  ModelError,
  type ModelCapabilities,
  type ModelGenerateRequest,
  type ModelGenerateResult,
  type ModelMessage,
  type ModelProvider,
  type ModelToolCall,
} from "../types.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface OllamaProviderOptions {
  /** Base URL, e.g. http://127.0.0.1:11434 (VANTA_MODEL_ENDPOINT). */
  baseUrl: string;
  /** Model name, e.g. llama3.2 (VANTA_MODEL_NAME). */
  model: string;
  /** Request timeout in ms (Pi 5 cold loads can be slow). Default 120000. */
  timeoutMs?: number;
  /** Injected fetch (defaults to global fetch). */
  fetch?: FetchLike;
  /** Ollama keep_alive, e.g. "5m". */
  keepAlive?: string;
}

/** Wire shapes (subset) of Ollama /api/chat. */
interface OllamaToolCall {
  id?: string;
  function?: { name?: string; arguments?: unknown };
}
interface OllamaChatMessage {
  role: string;
  content?: string;
  tool_calls?: OllamaToolCall[];
  tool_name?: string;
}
interface OllamaChatResponse {
  model?: string;
  message?: OllamaChatMessage;
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

export class OllamaProvider implements ModelProvider {
  readonly id: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(private readonly options: OllamaProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.id = `ollama:${options.model}`;
  }

  capabilities(): ModelCapabilities {
    // Tool calling depends on the pulled model; Ollama reports unsupported
    // models with an HTTP 400 which we normalize to UNSUPPORTED.
    return { streaming: false, toolCalling: true, structuredOutput: true };
  }

  /** Build the exact JSON body sent to /api/chat (exposed for tests). */
  buildRequestBody(request: ModelGenerateRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.options.model,
      messages: request.messages.map(toOllamaMessage),
      stream: false,
    };
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    const opts: Record<string, number> = {};
    if (request.temperature !== undefined) opts.temperature = request.temperature;
    if (request.maxTokens !== undefined) opts.num_predict = request.maxTokens;
    if (Object.keys(opts).length > 0) body.options = opts;
    if (request.structured) body.format = "json";
    if (this.options.keepAlive) body.keep_alive = this.options.keepAlive;
    return body;
  }

  async generate(request: ModelGenerateRequest): Promise<ModelGenerateResult> {
    const url = `${this.baseUrl}/api/chat`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onCallerAbort = () => controller.abort();
    request.signal?.addEventListener("abort", onCallerAbort, { once: true });

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(this.buildRequestBody(request)),
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        throw new ModelError("TIMEOUT", `Ollama request timed out or was aborted after ${this.timeoutMs}ms`, {
          cause: err,
        });
      }
      throw new ModelError("UNAVAILABLE", `Cannot reach Ollama at ${this.baseUrl}`, { cause: err });
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onCallerAbort);
    }

    const text = await safeText(response);
    if (!response.ok) {
      throw mapHttpError(response.status, text, this.options.model);
    }

    let parsed: OllamaChatResponse;
    try {
      parsed = JSON.parse(text) as OllamaChatResponse;
    } catch (err) {
      throw new ModelError("INVALID_RESPONSE", "Ollama returned non-JSON response", { cause: err });
    }
    if (parsed.error) {
      throw new ModelError("HTTP_ERROR", `Ollama error: ${parsed.error}`);
    }
    if (!parsed.message || typeof parsed.message !== "object") {
      throw new ModelError("INVALID_RESPONSE", "Ollama response missing `message`");
    }

    return normalizeResponse(parsed);
  }
}

function toOllamaMessage(m: ModelMessage): OllamaChatMessage {
  const out: OllamaChatMessage = { role: m.role, content: m.content };
  if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
    out.tool_calls = m.toolCalls.map((tc) => ({
      function: { name: tc.name, arguments: tc.arguments },
    }));
  }
  if (m.role === "tool" && m.name) {
    out.tool_name = m.name;
  }
  return out;
}

function normalizeResponse(parsed: OllamaChatResponse): ModelGenerateResult {
  const msg = parsed.message as OllamaChatMessage;
  const toolCalls: ModelToolCall[] = (msg.tool_calls ?? []).map((tc, i) => ({
    id: tc.id ?? `call_${i}`,
    name: tc.function?.name ?? "",
    arguments: normalizeArguments(tc.function?.arguments),
  }));

  const result: ModelGenerateResult = {
    content: msg.content ?? "",
    finishReason: parsed.done_reason,
    model: parsed.model,
    usage: {
      promptTokens: parsed.prompt_eval_count,
      completionTokens: parsed.eval_count,
      totalTokens:
        parsed.prompt_eval_count !== undefined && parsed.eval_count !== undefined
          ? parsed.prompt_eval_count + parsed.eval_count
          : undefined,
    },
  };
  if (toolCalls.length > 0) result.toolCalls = toolCalls;
  return result;
}

/** Ollama normally returns an object; some models emit a JSON string. */
function normalizeArguments(raw: unknown): JsonValue {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as JsonValue;
    } catch {
      return raw; // left malformed on purpose; validator rejects non-objects
    }
  }
  return raw as JsonValue;
}

function mapHttpError(status: number, body: string, model: string): ModelError {
  let message = body;
  try {
    const parsed = JSON.parse(body) as { error?: string };
    if (parsed.error) message = parsed.error;
  } catch {
    /* keep raw body */
  }
  const lower = message.toLowerCase();
  if (status === 404 || (lower.includes("model") && lower.includes("not found"))) {
    return new ModelError("MODEL_NOT_FOUND", `Ollama model "${model}" not found (try: ollama pull ${model})`, {
      status,
    });
  }
  if (lower.includes("does not support tools")) {
    return new ModelError("UNSUPPORTED", `Model "${model}" does not support tool calling`, { status });
  }
  if (lower.includes("context")) {
    return new ModelError("CONTEXT_OVERFLOW", message, { status });
  }
  if (status >= 500) {
    return new ModelError("UNAVAILABLE", `Ollama server error ${status}: ${message}`, { status });
  }
  return new ModelError("HTTP_ERROR", `Ollama HTTP ${status}: ${message}`, { status });
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}
