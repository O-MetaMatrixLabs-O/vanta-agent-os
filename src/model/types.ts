/**
 * Model Abstraction — provider-agnostic model interface.
 *
 * The runtime depends ONLY on this file. Concrete providers (Ollama first,
 * see `src/model/providers/`) implement `ModelProvider` and are wired in by a
 * composition root (e.g. `src/cli.ts`), never imported by core code.
 */

import type { JsonValue } from "../core/types.js";

export interface ModelCapabilities {
  streaming: boolean;
  toolCalling: boolean;
  structuredOutput: boolean;
  maxContextTokens?: number;
}

/** A tool call proposed by the model. Proposals are NOT authorizations. */
export interface ModelToolCall {
  id: string;
  name: string;
  /**
   * Arguments as returned by the model. Usually an object, but models can emit
   * malformed values (e.g. unparseable strings); validation happens downstream.
   */
  arguments: JsonValue;
}

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** For role=tool: the tool name the result belongs to. */
  name?: string;
  /** For role=tool: the id of the tool call this result answers. */
  toolCallId?: string;
  /** For role=assistant: tool calls the model proposed in this message. */
  toolCalls?: ModelToolCall[];
}

/** Tool schema advertised to the model (JSON Schema parameters). */
export interface ModelToolSpec {
  name: string;
  description: string;
  parameters: JsonValue;
}

export interface ModelGenerateRequest {
  messages: ModelMessage[];
  /** Optional tools the model may propose calling (schemas only). */
  tools?: ModelToolSpec[];
  temperature?: number;
  maxTokens?: number;
  /** Request JSON / structured object when supported. */
  structured?: boolean;
  /** Optional caller-supplied abort signal. */
  signal?: AbortSignal;
}

export interface ModelGenerateResult {
  content?: string;
  toolCalls?: ModelToolCall[];
  structured?: JsonValue;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  finishReason?: string;
  /** Provider-reported model name, when available. */
  model?: string;
}

export type ModelErrorCode =
  | "UNAVAILABLE"
  | "TIMEOUT"
  | "MODEL_NOT_FOUND"
  | "CONTEXT_OVERFLOW"
  | "UNSUPPORTED"
  | "HTTP_ERROR"
  | "INVALID_RESPONSE"
  | "UNKNOWN";

/** Normalized provider error. Providers must not leak transport-specific errors. */
export class ModelError extends Error {
  constructor(
    public readonly code: ModelErrorCode,
    message: string,
    public readonly details?: { status?: number; cause?: unknown },
  ) {
    super(message);
    this.name = "ModelError";
  }
}

/**
 * ModelProvider — generate (incl. tool-call proposals and structured output),
 * optional stream, capabilities.
 */
export interface ModelProvider {
  /** Stable identifier, e.g. "ollama:llama3.2". Used in logs. */
  readonly id: string;
  capabilities(): ModelCapabilities;
  generate(request: ModelGenerateRequest): Promise<ModelGenerateResult>;
  /** Optional streaming; Phase 1 providers may omit it. */
  stream?(request: ModelGenerateRequest): AsyncIterable<Partial<ModelGenerateResult>>;
}
