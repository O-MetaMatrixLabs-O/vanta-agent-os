/**
 * Model Abstraction — provider-agnostic model interface.
 * Implementations (Ollama, etc.) arrive in Phase 1 / Phase 6.
 */

import type { JsonValue } from "../core/types.js";

export interface ModelCapabilities {
  streaming: boolean;
  toolCalling: boolean;
  structuredOutput: boolean;
  maxContextTokens?: number;
}

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  toolCallId?: string;
}

export interface ModelToolCall {
  id: string;
  name: string;
  arguments: Record<string, JsonValue>;
}

export interface ModelGenerateRequest {
  messages: ModelMessage[];
  /** Optional tools the model may request (schemas only). */
  tools?: Array<{
    name: string;
    description: string;
    parameters: JsonValue;
  }>;
  temperature?: number;
  maxTokens?: number;
  /** Request JSON / structured object when supported. */
  structured?: boolean;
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
}

export type ModelErrorCode =
  | "UNAVAILABLE"
  | "TIMEOUT"
  | "CONTEXT_OVERFLOW"
  | "UNSUPPORTED"
  | "INVALID_RESPONSE"
  | "UNKNOWN";

export class ModelError extends Error {
  constructor(
    public readonly code: ModelErrorCode,
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "ModelError";
  }
}

/**
 * ModelProvider — generate, structured, tool-call, stream, capabilities.
 * No real network I/O in Phase 0.
 */
export interface ModelProvider {
  readonly id: string;
  capabilities(): ModelCapabilities;
  generate(request: ModelGenerateRequest): Promise<ModelGenerateResult>;
  /** Optional streaming; may throw UNSUPPORTED. */
  stream?(
    request: ModelGenerateRequest,
  ): AsyncIterable<Partial<ModelGenerateResult>>;
}
