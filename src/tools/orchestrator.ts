/**
 * Tool Orchestrator — the only path from a proposed tool call to execution.
 *
 *   lookup → Permission Engine → validate args (JSON Schema) → execute with
 *   timeout → normalize result
 *
 * Pipeline (ADR-012 rev.): permission → validate → execute. Every outcome
 * (unknown tool → denied, invalid args, denial, approval required,
 * thrown error, MCP isError, timeout) is a structured `ToolInvocationResult`.
 * The orchestrator never throws for tool-level problems.
 */

import type { JsonValue } from "../core/types.js";
import { silentLogger, type Logger } from "../observability/logger.js";
import type { ApprovalContext, PermissionDecision, PermissionEngine } from "./permissions.js";
import type { ToolDefinition, ToolRegistry } from "./registry.js";
import { AjvArgumentValidator, type ArgumentValidator } from "./validation.js";

export interface ToolInvocationRequest {
  toolName: string;
  /** Raw arguments as proposed (may be malformed). */
  args: unknown;
  callId?: string;
  sessionId?: string;
  /** Correlation id of the user turn (logs only). */
  turnId?: string;
  /** Model that proposed the call (logs only; never affects authorization). */
  modelId?: string;
  requestedBy?: "model" | "user" | "system";
  /**
   * Optional caller cancellation (Phase 2 Task Engine). Linked to the internal
   * timeout controller, so it reaches the executor (e.g. the MCP request). It
   * never affects authorization.
   */
  signal?: AbortSignal;
  /**
   * Optional scoped-approval context (ADR-017 Stage 4). Passed as data to the
   * Permission Engine; never decides authorization on its own.
   */
  readonly approval?: ApprovalContext;
  /**
   * Called synchronously immediately BEFORE the external call is dispatched
   * (e.g. right before the MCP request is sent). If it throws, the call is
   * not dispatched. Required for `allow_with_approval` so atomic consumption
   * is durably persisted before any external side effect.
   */
  onDispatch?: (permission: PermissionDecision) => void;
}

/** Why a failed execution failed. Lets callers tell a tool-reported error from an unknown outcome. */
export type ToolFailureKind = "tool_reported" | "exception" | "timeout" | "aborted";

export type ToolResultStatus =
  | "success"
  | "tool_error"
  | "timeout"
  | "denied"
  | "approval_required"
  | "invalid_arguments"
  | "dry_run_simulated"
  | "skipped"
  /** Caller aborted via `signal`. `executed` tells whether the executor had been invoked. */
  | "cancelled";

export interface ToolInvocationResult {
  ok: boolean;
  status: ToolResultStatus;
  toolName: string;
  callId?: string;
  /** Normalized textual output (success or tool-reported error text). */
  output?: string;
  /** Structured output when the tool provided one. */
  structured?: JsonValue;
  error?: string;
  validationErrors?: string[];
  permission?: PermissionDecision;
  /** Task-state equivalent for approval_required results (used by the Phase 2 Task Engine). */
  taskState?: "AWAITING_APPROVAL";
  /** Set for tool_error / timeout / cancelled-after-execution. */
  failureKind?: ToolFailureKind;
  /**
   * True once the external call may have been sent (the dispatch point was
   * passed). false = the call was certainly not sent, so no side effect could
   * have occurred. Pre-execution outcomes are always false.
   */
  dispatched?: boolean;
  /** True if the executor was actually invoked. */
  executed: boolean;
  dryRun: boolean;
  latencyMs: number;
}

/** Output produced by an executor before normalization. */
export interface ToolExecutionOutput {
  isError: boolean;
  content: string;
  structured?: JsonValue;
}

/** Executes an already-authorized tool. Implemented by MCP gateway / native tools. */
export interface ToolExecutor {
  /**
   * If true, the executor calls `options.onDispatch()` itself immediately
   * before sending the external request, so failures before that point are
   * known not-dispatched. Otherwise the orchestrator conservatively marks the
   * call dispatched just before invoking `execute`.
   */
  readonly reportsDispatch?: boolean;
  execute(
    tool: ToolDefinition,
    args: Record<string, JsonValue>,
    options: { signal: AbortSignal; timeoutMs: number; onDispatch?: () => void },
  ): Promise<ToolExecutionOutput>;
}

export interface ToolOrchestrator {
  invoke(request: ToolInvocationRequest): Promise<ToolInvocationResult>;
  /**
   * Authorization only: ask the Permission Engine whether this tool would be
   * permitted right now, exactly as `invoke` would ask, without validating
   * or executing anything. `invoke` always re-checks independently.
   */
  authorize?(request: Pick<ToolInvocationRequest, "toolName" | "requestedBy" | "sessionId" | "approval">): Promise<PermissionDecision>;
}

export interface DefaultToolOrchestratorOptions {
  registry: ToolRegistry;
  permissions: PermissionEngine;
  executors: Partial<Record<ToolDefinition["source"], ToolExecutor>>;
  validator?: ArgumentValidator;
  logger?: Logger;
  timeoutMs?: number;
  /** When true, tools with risk > 0 are simulated instead of executed. */
  dryRun?: boolean;
}

class ToolCancelledError extends Error {
  constructor() {
    super("tool call cancelled");
    this.name = "ToolCancelledError";
  }
}

class ToolTimeoutError extends Error {
  constructor(ms: number) {
    super(`tool timed out after ${ms}ms`);
    this.name = "ToolTimeoutError";
  }
}

export class DefaultToolOrchestrator implements ToolOrchestrator {
  private readonly validator: ArgumentValidator;
  private readonly logger: Logger;
  private readonly timeoutMs: number;
  private readonly dryRun: boolean;

  constructor(private readonly options: DefaultToolOrchestratorOptions) {
    this.validator = options.validator ?? new AjvArgumentValidator();
    this.logger = options.logger ?? silentLogger;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.dryRun = options.dryRun ?? false;
  }

  async invoke(request: ToolInvocationRequest): Promise<ToolInvocationResult> {
    const started = Date.now();
    const base = { toolName: request.toolName, callId: request.callId, dryRun: this.dryRun };
    const finish = (r: Omit<ToolInvocationResult, "latencyMs" | keyof typeof base>): ToolInvocationResult => {
      const result: ToolInvocationResult = { ...base, ...r, latencyMs: Date.now() - started };
      this.logResult(request, result);
      return result;
    };

    // 1. Authorization FIRST (ADR-012): the Permission Engine judges every
    //    request, including unknown tool names, before anything else happens.
    const tool = this.options.registry.get(request.toolName);
    const permission = await this.authorize(request);

    if (permission.kind === "deny" || !tool) {
      return finish({ ok: false, status: "denied", executed: false, permission, error: permission.reason });
    }
    if (permission.kind === "require_approval") {
      return finish({
        ok: false,
        status: "approval_required",
        taskState: "AWAITING_APPROVAL",
        executed: false,
        permission,
        error: `${permission.reason}. No approval mechanism exists yet; not executed. Changing autonomy is configuration, not approval.`,
      });
    }
    if (permission.kind === "allow_with_approval") {
      // Fail closed (Stage 4, S4-D2): allow_with_approval may execute ONLY when
      // a synchronous pre-dispatch consumption hook is provided and approvalId is present.
      if (typeof request.onDispatch !== "function" || typeof permission.approvalId !== "string" || permission.approvalId.length === 0) {
        return finish({
          ok: false,
          status: "approval_required",
          taskState: "AWAITING_APPROVAL",
          executed: false,
          permission,
          error: `${permission.reason}. Scoped approval requires a durable pre-dispatch consumption hook; not executed.`,
        });
      }
    } else if (permission.kind !== "allow") {
      return finish({
        ok: false,
        status: "approval_required",
        taskState: "AWAITING_APPROVAL",
        executed: false,
        permission,
        error: `${permission.reason}. Unrecognized permission decision; not executed.`,
      });
    }

    // 2. Argument validation (only for authorized calls).
    const validation = this.validator.validate(tool, request.args);
    if (!validation.ok) {
      return finish({
        ok: false,
        status: "invalid_arguments",
        executed: false,
        permission,
        error: "arguments failed schema validation",
        validationErrors: validation.errors,
      });
    }
    const args = request.args as Record<string, JsonValue>;

    if (this.dryRun && tool.riskLevel > 0) {
      return finish({
        ok: true,
        status: "dry_run_simulated",
        executed: false,
        permission,
        output: `[dry-run] ${tool.name} would be called with the validated arguments; no side effects performed.`,
      });
    }

    const executor = this.options.executors[tool.source];
    if (!executor) {
      return finish({
        ok: false,
        status: "tool_error",
        executed: false,
        permission,
        error: `no executor configured for source "${tool.source}"`,
      });
    }

    if (request.signal?.aborted) {
      return finish({ ok: false, status: "cancelled", executed: false, permission, error: "cancelled before execution" });
    }

    let dispatched = false;
    const markDispatched = () => {
      if (dispatched) return;
      request.onDispatch?.(permission); // may throw → call is not dispatched
      dispatched = true;
    };
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let onCallerAbort: (() => void) | undefined;
    try {
      const callerAbort = new Promise<never>((_, reject) => {
        if (!request.signal) return;
        onCallerAbort = () => {
          controller.abort();
          reject(new ToolCancelledError());
        };
        request.signal.addEventListener("abort", onCallerAbort, { once: true });
      });
      callerAbort.catch(() => undefined);
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new ToolTimeoutError(this.timeoutMs));
        }, this.timeoutMs);
      });
      if (!executor.reportsDispatch) markDispatched();
      const execution = executor.execute(tool, args, {
        signal: controller.signal,
        timeoutMs: this.timeoutMs,
        onDispatch: markDispatched,
      });
      execution.catch(() => undefined); // avoid unhandled rejection if timeout wins
      const out = await Promise.race([execution, timeout, callerAbort]);

      if (out.isError) {
        return finish({
          ok: false,
          status: "tool_error",
          executed: true,
          permission,
          output: out.content,
          dispatched,
          failureKind: "tool_reported",
          error: out.content || "tool reported an error",
        });
      }
      return finish({
        ok: true,
        status: "success",
        executed: true,
        dispatched,
        permission,
        output: out.content,
        structured: out.structured,
      });
    } catch (err) {
      if (err instanceof ToolTimeoutError) {
        return finish({ ok: false, status: "timeout", executed: true, dispatched, failureKind: "timeout", permission, error: err.message });
      }
      if (err instanceof ToolCancelledError || request.signal?.aborted) {
        return finish({ ok: false, status: "cancelled", executed: true, dispatched, failureKind: "aborted", permission, error: dispatched ? "cancelled after dispatch" : "cancelled before dispatch" });
      }
      return finish({
        ok: false,
        status: "tool_error",
        executed: true,
        dispatched,
        failureKind: "exception",
        permission,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (onCallerAbort) request.signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  async authorize(
    request: Pick<ToolInvocationRequest, "toolName" | "requestedBy" | "sessionId" | "approval">,
  ): Promise<PermissionDecision> {
    const tool = this.options.registry.get(request.toolName);
    return this.options.permissions.evaluate({
      toolName: request.toolName,
      registered: tool !== undefined,
      riskLevel: tool?.riskLevel,
      riskClassified: tool ? (tool.riskClassified ?? tool.source === "native") : false,
      requestedBy: request.requestedBy ?? "model",
      dryRun: this.dryRun,
      sessionId: request.sessionId,
      ...(request.approval !== undefined ? { approval: request.approval } : {}),
    });
  }

  private logResult(request: ToolInvocationRequest, result: ToolInvocationResult): void {
    const level = result.ok ? "info" : result.status === "denied" || result.status === "approval_required" ? "warn" : "error";
    this.logger.log(level, "tool.invocation", {
      sessionId: request.sessionId,
      turnId: request.turnId,
      model: request.modelId,
      tool: result.toolName,
      args: toJsonValue(request.args),
      permissionDecision: result.permission?.kind,
      permissionReason: result.permission?.reason,
      status: result.status,
      latencyMs: result.latencyMs,
      error: result.error,
      fields: result.validationErrors ? { validationErrors: result.validationErrors } : undefined,
    });
  }
}

function toJsonValue(value: unknown): JsonValue {
  try {
    return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
  } catch {
    return "[unserializable]";
  }
}
