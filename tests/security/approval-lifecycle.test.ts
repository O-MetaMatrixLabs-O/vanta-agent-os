/** Stage 1: pure approval lifecycle transition table (L-1). No persistence, no events. */
import { describe, expect, it } from "vitest";
import {
  APPROVAL_STATES,
  IllegalApprovalTransition,
  TERMINAL_APPROVAL_STATES,
  approvalTransition,
  isLegalApprovalTransition,
  type ApprovalState,
} from "../../src/security/approval-types.js";

const LEGAL: Record<string, ApprovalState[]> = {
  "(none)": ["PENDING"],
  PENDING: ["GRANTED", "REJECTED", "REVOKED", "EXPIRED", "INVALIDATED"],
  GRANTED: ["CONSUMED", "REVOKED", "EXPIRED", "INVALIDATED"],
};

describe("approval lifecycle", () => {
  it("L-1 full from×to table: exactly the legal set is allowed", () => {
    let legal = 0;
    for (const from of [null, ...APPROVAL_STATES] as (ApprovalState | null)[]) {
      for (const to of APPROVAL_STATES) {
        const expected = (LEGAL[from ?? "(none)"] ?? []).includes(to);
        expect(isLegalApprovalTransition(from, to), `${from}→${to}`).toBe(expected);
        if (expected) {
          legal++;
          expect(() => approvalTransition(from, to)).not.toThrow();
        } else expect(() => approvalTransition(from, to)).toThrow(IllegalApprovalTransition);
      }
    }
    expect(legal).toBe(10);
  });

  it("L-1 terminal states are absorbing; nothing returns to GRANTED or PENDING", () => {
    expect([...TERMINAL_APPROVAL_STATES].sort()).toEqual(["CONSUMED", "EXPIRED", "INVALIDATED", "REJECTED", "REVOKED"]);
    for (const t of TERMINAL_APPROVAL_STATES) for (const to of APPROVAL_STATES) expect(isLegalApprovalTransition(t, to)).toBe(false);
    expect(isLegalApprovalTransition("CONSUMED", "GRANTED")).toBe(false);
    expect(isLegalApprovalTransition("PENDING", "CONSUMED")).toBe(false);
    expect(isLegalApprovalTransition("GRANTED", "GRANTED")).toBe(false);
    expect(Object.isFrozen(APPROVAL_STATES)).toBe(true);
  });
});
