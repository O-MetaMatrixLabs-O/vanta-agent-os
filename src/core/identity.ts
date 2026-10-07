/**
 * Identity is separate from runtime.
 * Persona / org identity must not be conflated with process config or secrets.
 */

import type { JsonValue } from "./types.js";

/** Agent / org identity configuration (no credentials). */
export interface IdentityConfig {
  /** Display name for the agent instance. */
  displayName: string;
  /** Owner organization. */
  owner: string;
  /** Optional short persona description (non-secret). */
  personaSummary?: string;
  /** Stable instance id (not a secret). */
  instanceId: string;
  /** Extensible non-secret attributes. */
  attributes?: Record<string, JsonValue>;
}
