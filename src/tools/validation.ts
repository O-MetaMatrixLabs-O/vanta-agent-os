/**
 * Tool argument validation against the tool's JSON Schema (ajv).
 * Runs before permission checks and execution; failures are returned to the
 * model as structured results, never thrown.
 */

import { Ajv, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import type { JsonValue } from "../core/types.js";
import type { ToolDefinition } from "./registry.js";

// ajv-formats is CJS; normalize default export under NodeNext.
const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ??
  addFormatsModule) as (ajv: Ajv | Ajv2020) => void;

export type ValidationResult = { ok: true } | { ok: false; errors: string[] };

export interface ArgumentValidator {
  validate(tool: ToolDefinition, args: unknown): ValidationResult;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export class AjvArgumentValidator implements ArgumentValidator {
  private readonly draft7 = new Ajv({ allErrors: true, strict: false });
  private readonly draft2020 = new Ajv2020({ allErrors: true, strict: false });
  private readonly cache = new Map<string, ValidateFunction>();

  constructor() {
    addFormats(this.draft7);
    addFormats(this.draft2020);
  }

  validate(tool: ToolDefinition, args: unknown): ValidationResult {
    if (!isPlainObject(args)) {
      return { ok: false, errors: ["arguments must be a JSON object"] };
    }
    let fn: ValidateFunction;
    try {
      fn = this.compile(tool);
    } catch (err) {
      // A broken schema must not let arguments through.
      return { ok: false, errors: [`tool schema could not be compiled: ${(err as Error).message}`] };
    }
    if (fn(args)) return { ok: true };
    const errors = (fn.errors ?? []).map((e) => {
      const path = e.instancePath || "(root)";
      return `${path} ${e.message ?? "is invalid"}`.trim();
    });
    return { ok: false, errors: errors.length > 0 ? errors : ["arguments are invalid"] };
  }

  private compile(tool: ToolDefinition): ValidateFunction {
    const key = `${tool.source}:${tool.mcpServerId ?? ""}:${tool.name}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    const schema = isPlainObject(tool.parameters) ? { ...(tool.parameters as Record<string, JsonValue>) } : {};
    const declared = typeof schema.$schema === "string" ? schema.$schema : "";
    delete schema.$schema;
    const ajv = declared.includes("2020-12") ? this.draft2020 : this.draft7;
    const fn = ajv.compile(schema);
    this.cache.set(key, fn);
    return fn;
  }
}
