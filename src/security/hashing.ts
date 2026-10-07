/**
 * Domain-separated SHA-256 over vanta-jcs-v1 (Stage 1, ADR-017 §5.3).
 *
 *   H(tag, v) = SHA-256( UTF-8(tag + "\n") || UTF-8(canonicalize(v)) )   → lowercase hex
 *
 * Exactly three v1 domains. A distinct tag per object type prevents cross-type
 * collisions; the "-v1" suffix ties hashes to the vanta-jcs-v1 profile, so a future
 * profile uses new tags and never reinterprets v1 hashes. Integrity, not authorization.
 */

import { createHash } from "node:crypto";
import { canonicalize, CANONICAL_LIMITS, type CanonicalLimits } from "./canonicalization.js";

export const DOMAIN = Object.freeze({
  schema: "vanta-schema-v1",
  policy: "vanta-policy-v1",
  approval: "vanta-approval-v1",
} as const);

export type DomainTag = (typeof DOMAIN)[keyof typeof DOMAIN];

declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };
export type Sha256Hex = Brand<string, "Sha256Hex">;
export type SchemaHash = Sha256Hex & { readonly __schemaHash: true };
export type PolicyFingerprint = Sha256Hex & { readonly __policyFingerprint: true };
export type BindingHash = Sha256Hex & { readonly __bindingHash: true };

const HEX64 = /^[0-9a-f]{64}$/;

export function isSha256Hex(v: unknown): v is Sha256Hex {
  return typeof v === "string" && HEX64.test(v);
}

/** The exact prefix bytes for a domain: UTF-8(tag + "\n"). */
export function domainPrefix(tag: DomainTag): Uint8Array {
  return new TextEncoder().encode(`${tag}\n`);
}

/** H(tag, v). Throws CanonicalizationError (fail closed) if v is outside the profile. */
export function domainHash(tag: DomainTag, value: unknown, limits: CanonicalLimits = CANONICAL_LIMITS): Sha256Hex {
  if (!Object.values(DOMAIN).includes(tag)) throw new Error(`unknown hash domain: ${String(tag)}`);
  const body = canonicalize(value, limits);
  return createHash("sha256").update(domainPrefix(tag)).update(body, "utf8").digest("hex") as Sha256Hex;
}
