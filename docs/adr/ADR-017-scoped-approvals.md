# ADR-017: Scoped Approvals

- **Status:** **Proposed (revision 3). Architecture accepted in principle by owner 2026-10-07. Implementation NOT authorized.** ADR acceptance authorizes no implementation; each stage (§17) requires separate owner approval. Nothing in this ADR is implemented.
- **Location:** `docs/adr/ADR-017-scoped-approvals.md`. Revisions 1–2 were reviewed as standalone drafts outside the repository.
- **Grounded in:** `vanta-agent-os` `main` @ `4950b36` (Phase 2.1 merged), plus ADR-014 Addendum A4 (branch `docs/adr-014-o1-amendment`, commit `30ac7ee`).
- **Builds on:**
  - ADR-012 (authorization policy and pipeline);
  - ADR-014 (Task Engine, plus addenda A1–A3: `outcomeUnknown`, pause, locks);
  - ADR-015 (Phase 2.1: log tail repair, simulated marker, log linkage);
  - ADR-016 (direction).
- **Phase numbering:** this is a capability ADR. The number 3 stays retired and is not reused.

## 0. Governance

- **Process:** AI proposes → owner approves → AI implements → tests and PR → owner merges.
- **Implementation never starts merely because this ADR is accepted.** Each stage (§17) requires a separate, explicit implementation authorization.
- **Increasing autonomy never increases authority.**
- **An approval never silently becomes a standing permission.**

## 1. Purpose and scope

**Purpose:** let the owner authorize **one exact execution attempt of one task step's exact action** that configured policy would otherwise not run, without changing global autonomy.

Today the only lever is process-wide `VANTA_AUTONOMY_LEVEL` (`src/config/schema.ts` `loadConfigFromEnv`). By ADR-014 D2, that is configuration, not approval.

**Why before autonomous execution:** a loop that proposes actions at runtime, combined with process-wide elevation, would execute model-chosen actions under blanket authority. Scoped approvals provide a per-action, human-granted, argument-bound, auditable authorization primitive first.

**In scope (v1):**
- tool steps of Task Engine tasks (`src/tasks/engine.ts` `runStep`);
- the CLI lifecycle commands;
- approval events in the task log;
- Permission Engine integration.

**Owner decision 8:** Phase 1 one-off chat turns (`VantaRuntime.runTurn`, `src/core/runtime.ts`) have **no** approval path. They keep returning `approval_required` with no execution.

**An approval explicitly does NOT authorize:**
- another task, step, tool, server, schema, or argument value;
- any use after expiry, revocation, rejection, invalidation, or consumption;
- a retry, including retries of idempotent tools (owner decision 4);
- a re-run after recovery;
- unblocking BLOCKED;
- raising autonomy;
- bypassing any hard denial;
- risk above the approval ceiling;
- risk 4.

## 2. The four concepts stay independent

| Concept | Question it answers | Source | May grant? | May restrict? |
|---|---|---|---|---|
| **Risk** | What can this tool do? | local classification (`ToolDefinition.riskLevel`, `McpServerConfig.toolRisk`) | no (input) | yes (via policy) |
| **Autonomy** | What may run without a human, by configuration? | `VantaConfig.autonomyLevel` | only through deliberate configuration | yes |
| **Approval** | Did a human authorize *this exact attempt*? | owner CLI, recorded per task | only together with Permission Engine eligibility | n/a |
| **Provenance** | Where did each argument value come from? | recorded by the engine | **never** | yes |

In short:

- **Risk** = what the action can do;
- **Autonomy** = what policy permits without intervention;
- **Approval** = explicit human authorization;
- **Provenance** = where the data/arguments came from.

These are never merged into a single "permission level". The Permission Engine (`src/tools/permissions.ts`) combines them as **separate inputs** in a pure function.

## 3. Binding semantics

**One approval authorizes exactly one execution attempt for exactly one task step's exact action, under the authorization context it was granted for.**

It must not be:
- moved to another task or step;
- reused for another tool or other arguments;
- used after expiry, revocation, or consumption;
- used for a retry;
- used to unblock BLOCKED;
- used to raise autonomy;
- used to bypass a hard denial.

The binding (§5) includes at minimum:
- task identity;
- step identity;
- tool identity;
- tool schema identity/version;
- the canonicalized final arguments;
- risk;
- the idempotency classification;
- the policy fingerprint/context;
- argument/data provenance;
- the approval protocol/version.

**Attempt binding.** The envelope binds `attempt` = the step's next attempt number (`StepRecord.attempts + 1`, `src/tasks/types.ts`) at request time.
- A known pre-send failure (nothing sent; ADR-014 A1) does **not** consume the approval and does **not** increase the attempt number for approval purposes. See §10.
- Once a `step_dispatched` record exists and the outcome is not established, the task is BLOCKED (§10.1, ADR-014 A4). There is no "next attempt" to approve, whether or not the tool is idempotent.
- A retry after a *known* outcome (e.g. a known failure where policy permits a retry) is a new attempt. It needs its own authorization decision and, where required, its own approval (decision 4).

## 4. Check ordering (normative)

| # | Step | Who | Notes |
|---|---|---|---|
| 1 | Identify tool | engine/orchestrator: `registry.get` | unknown → continue to 5 (denied there) |
| 2 | Resolve final args from permitted prior outputs | engine `resolveArgs` (`engine.ts:487`) | **data resolution and serialization only, not schema validation**. Substitutes `$fromStep` (whole-value, truncated as today). No schema defaults are applied (Ajv is created without `useDefaults`/`coerceTypes`, `src/tools/validation.ts:28-29`), so the args hashed are exactly the args sent |
| 3 | Construct the canonical authorization representation | new canonicalization module (pure) | strict profile (§5); rejects non-JSON or ambiguous values → known failure, nothing sent |
| 4 | Compute binding hash | same module | SHA-256 with domain separation |
| 5 | Hard-denial conditions | Permission Engine | unknown, denylist, not in allowlist, unclassified, risk 4 for approvals, plus any other non-overridable restriction → **deny; approval ignored** |
| 6 | Existing autonomy/risk policy | Permission Engine (ADR-012 rules 5–7, unchanged) | `allow` → proceed **without** approval (an approval is not consumed) |
| 7 | Approval-eligibility | Permission Engine | eligible iff the base decision is `require_approval` (autonomy 0) or `risk_exceeds_autonomy`, AND risk ≤ approval ceiling, AND no provenance restriction (§7), AND dry-run is not active (§12) |
| 8 | Match and validate the scoped approval | Permission Engine (approval supplied **as data**) | state GRANTED, not expired at `now`, `bindingHash` equal to the recomputed hash, same task, step and attempt → `allow_with_approval(approvalId)`; otherwise `require_approval` (no execution) |
| 9 | Schema validation | orchestrator (`invoke`, `orchestrator.ts:187`) | **mandatory before execution**; failure → known `invalid_arguments`, approval **not** consumed |
| 10 | Atomically record consumption | engine `onDispatch` hook → `step_dispatched` (fsync) | consumption is a field **of the same record** as the 'sent' checkpoint (§10) |
| 11 | Execute | executor (MCP gateway calls `client.callTool` only after the hook returns) | existing behavior |

**Why schema validation stays after authorization but is mandatory before execution:**
- ADR-012 keeps unauthorized requests from receiving schema feedback, and from making the schema the effective gate.
- Validating before execution guarantees that an approved but malformed action never runs.
- Steps 2–4 only *serialize* what will be sent. They interpret no schema semantics and therefore don't conflict with ADR-012.

**Display (owner decision 3):** the approval request may show the schema-validation result, computed at request time for clarity. It is **informational only and grants nothing**. Step 9 still runs at execution time.

## 5. Canonicalization and hash specification (BLOCKING item, formal)

### 5.1 Goals

- **(G1)** Semantically different authorized actions must not share the same canonical representation merely because they have different JSON formatting, key ordering, or equivalent serialization quirks.
- **(G2, inverse)** Formatting variants of the *same* value must map to the *same* representation: key order, whitespace, `1` vs `1.0` vs `1e0`, and string escape style.
- **(G3)** The hash covers **what will actually be sent**.

**Collision resistance vs canonicalization correctness.**
- SHA-256 collision and preimage resistance is *assumed*.
- The real risk is **deterministic canonicalization correctness**, i.e. two different actions producing the same bytes, or the same action producing different bytes. That is what must be specified and tested.

### 5.2 Value profile ("vanta-jcs-v1"): a strict subset of RFC 8785 JCS

Inputs are first checked by a **strict validator**, then serialized per RFC 8785.

| Type | Rule |
|---|---|
| Object | plain object; keys are strings; **duplicate keys rejected**. Task-definition files must be parsed with a duplicate-detecting JSON parser, because `JSON.parse` in `cli-task.ts:107` silently keeps the last value. Members are sorted by UTF-16 code units (RFC 8785 §3.2.3) |
| Array | order preserved; elements are canonicalized recursively |
| String | **exact code points; no Unicode normalization (no NFC/NFD).** Visually similar but different strings stay distinct. **Unpaired surrogates rejected.** Serialized per RFC 8785 (escape only `"`, `\`, and U+0000–U+001F using `\b \t \n \f \r` or `\u00XX`; everything else literal UTF-8) |
| Number | IEEE-754 double; **NaN and ±Infinity rejected**. **Numbers with magnitude ≥ 2^53 rejected**: every such double is an integer, it may already have lost precision, and large integers must be passed as strings. Serialization per ECMAScript `Number.prototype.toString` (RFC 8785 §3.2.2.3). **`-0` canonicalizes to `0`.** Justification: the MCP/JSON wire form `JSON.stringify(-0)` is `"0"`, so the tool receives the same action (G3) |
| Boolean / null | `true`, `false`, `null` |
| Omitted vs null | **distinct**: an absent key is absent; `{"b":null}` ≠ `{}`. Schema defaults are **not** applied before hashing |
| Rejected (non-JSON) | `undefined`, functions, symbols, BigInt, Date, Buffer/TypedArray, Map/Set, class instances, cyclic structures |
| Limits | depth ≤ 32; canonical size ≤ 64 KiB per argument set; ≤ 1024 total members. Exceeding a limit → rejected, nothing sent |

### 5.3 Sub-hashes (each domain-separated)

```
H(tag, v) = SHA-256( UTF-8(tag) || JCS(v) )        tag ends with "\n"
schemaHash        = H("vanta-schema-v1\n",  tool.parameters)           // MCP inputSchema / native parameters as registered
policyFingerprint = H("vanta-policy-v1\n",  PolicyProjection)              // §5.4
bindingHash       = H("vanta-approval-v1\n", ApprovalEnvelope)          // §5.5
```

### 5.4 Policy fingerprint (minimal policy projection)

**Definition:** "The policy fingerprint represents the minimal policy projection relevant to the exact authorization decision being made."

Invariant, verbatim: **"If changing policy could change authorization for this exact operation, the approval must become invalid."**

The converse is also intended: changes that cannot affect this operation must not invalidate it.

**Included:**
- tool-specific allow/deny;
- risk classification;
- idempotency classification;
- the applicable autonomy configuration;
- the applicable approval ceiling;
- relevant global restrictions.

**Excluded:**
- unrelated tools;
- unrelated allowlist/denylist entries;
- unrelated MCP server configuration;
- task limits;
- logging and other settings;
- dry-run (owner decision 5: not a hash field; enforced as a separate refusal, §12).

**Exact structure (`PolicyProjection`, all fields required, `vanta-jcs-v1`):**

```
{
  "policyVersion": 1,                                   // PolicyPermissionEngine rule-set version
  "tool": { "name": string, "source": "native"|"mcp",
            "serverId": string|null, "serverToolName": string|null },
  "toolRule": { "denylisted": boolean,                  // this tool only
                "allowlistMode": "unrestricted"|"restricted",
                "allowlisted": boolean|null },          // null iff unrestricted
  "classification": { "riskLevel": 0..4, "classified": boolean, "idempotent": boolean },
  "autonomy": { "level": 0..4 },                        // applicable autonomy config
  "approval": { "maxRisk": 0..3 },                      // effective (clamped) ceiling
  "globalRestrictions": { "approvalAbsoluteMaxRisk": 3, "riskFourApprovable": false,
                          "unknownToolsDenied": true, "unclassifiedToolsDenied": true }
}
policyFingerprint = SHA-256( UTF-8("vanta-policy-v1\n") || JCS(PolicyProjection) )
```

**Autonomy is included** because it is applicable to this decision; any change invalidates (fail closed). If raised autonomy makes policy `allow` the step, it runs without consuming the approval (§4 step 6).

`globalRestrictions` holds the constants of the v1 policy. Changing any of them requires a `policyVersion` bump and invalidates every approval.

### 5.5 ApprovalEnvelope (fields and types, all required)

```
{
  "protocol": "vanta-approval",            // string constant
  "version": 1,                            // integer
  "task": { "taskId": string },
  "step": { "stepId": string, "attempt": integer },
  "tool": { "name": string, "source": "native"|"mcp", "serverId": string|null,
            "serverToolName": string|null, "schemaHash": hex64 },
  "args": object,                          // final resolved args (vanta-jcs-v1)
  "riskLevel": integer, "idempotent": boolean,
  "policyFingerprint": hex64,
  "provenance": { <argName>: [origin-label, ...] },   // §7, labels sorted, deduped
  "requestNonce": hex16                    // random per PENDING request
}
```

Absent optional identity fields are encoded as explicit `null`, never omitted, so field presence is fixed.

### 5.6 Worked example

Computed in a scratch script in `/tmp`. The serialized form was cross-checked byte-for-byte against `canonicalize@5.1.0`.

- `schemaHash` of `{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"],"additionalProperties":false}` = `f928ae8cd99aed50e12bcb0d5026a5f29cf7bee12c7f58de4cb9fad305fcbec4`
- `PolicyProjection` canonical bytes:

```
{"approval":{"maxRisk":2},"autonomy":{"level":0},"classification":{"classified":true,"idempotent":false,"riskLevel":2},"globalRestrictions":{"approvalAbsoluteMaxRisk":3,"riskFourApprovable":false,"unclassifiedToolsDenied":true,"unknownToolsDenied":true},"policyVersion":1,"tool":{"name":"write_file","serverId":"fs-local","serverToolName":"write_file","source":"mcp"},"toolRule":{"allowlistMode":"unrestricted","allowlisted":null,"denylisted":false}}
```

- `policyFingerprint` = `fc406328ab2523725187e07c8cd4f719f2edfcdb4af6e73527577bbf06397421`
- Canonical envelope bytes (UTF-8):

```
{"args":{"content":"Meeting moved to 3pm","path":"/home/matt/notes.txt"},"idempotent":false,"policyFingerprint":"fc406328ab2523725187e07c8cd4f719f2edfcdb4af6e73527577bbf06397421","protocol":"vanta-approval","provenance":{"content":["model_output:draft"],"path":["task_definition"]},"requestNonce":"4f1c2a9e0b7d6c35","riskLevel":2,"step":{"attempt":1,"stepId":"write"},"task":{"taskId":"t-mywpiww0-1a2b3c4d"},"tool":{"name":"write_file","schemaHash":"f928ae8cd99aed50e12bcb0d5026a5f29cf7bee12c7f58de4cb9fad305fcbec4","serverId":"fs-local","serverToolName":"write_file","source":"mcp"},"version":1}
```

- `bindingHash = SHA-256("vanta-approval-v1\n" || bytes)` = **`1576c5f3ca50084668a24699e5d33a737ae6978cc87a256a6106122a6a3d41c3`**. The CLI displays `1576c5f3ca50…`.
- **This is a frozen regression vector (SA-20).** Revision 2's `493a8fa7…` is superseded, because the policy projection changed.

Verified properties (same script):
- reordered argument keys → the same hash;
- `1`, `1.0` and `1e0` → `1`;
- `{"a":1}` vs `{"a":1,"b":null}` → different;
- NFC `"café"` (U+00E9) vs NFD (`e` + U+0301) → different;
- NaN, Infinity, 2^53, and a lone surrogate → rejected;
- `-0` → `0`;
- `0.1+0.2` → `0.30000000000000004`;
- RFC 8785 number samples within the profile → match.

### 5.7 Library decision

Candidates checked with `npm view` (nothing was installed in the repo):
- `canonicalize@5.1.0` (Apache-2.0, by RFC 8785 co-author S. Erdtman);
- `json-canonicalize@3.0.1` (MIT);
- `@truestamp/canonify@2.1.0` (MIT, last updated 2023).

Finding: `canonicalize@5.1.0` rejects NaN and lone surrogates, but **silently serializes 2^60 as the lossy `"1152921504606847000"`**. Libraries implement serialization, not Vanta's stricter profile.

**Decision (owner, Q-A resolved):**
- The **production authorization path uses a small in-repo module**: a strict validator followed by an RFC 8785 serializer.
- Vanta's strict rules (§5.2) are authoritative.
- **Strict numeric and precision validation (finite, magnitude < 2^53, no unsafe integers), plus string and structure validation, runs before any potentially lossy serialization.**
- `canonicalize@5.1.0` is added **only as a pinned dev/test reference** for differential tests. It must **not** be imported by production code. An architecture test enforces this (SA-86).

Tests:
- RFC 8785 conformance vectors within the profile (Appendix B numbers, the §3.2.3 sorting example);
- property tests: permutation invariance, round-trip stability, distinct generated values → distinct bytes;
- differential tests against the pinned reference on profile-valid inputs;
- the frozen worked-example hash.

## 6. Permission Engine is the sole authority

- The approval is supplied to `evaluate()` **as data**: the candidate approval record plus the recomputed `bindingHash` and `now`.
- Only the Permission Engine returns `allow_with_approval(approvalId)`.
- `tasks/` and the CLI never construct decisions. The existing architecture test (T19) is extended to the new kind.
- The approval mechanism does **not**:
  - execute tools;
  - bypass policy;
  - modify autonomy, risk, allowlist, or denylist;
  - constitute a second permission system.
- Invariants, verbatim:
  - **"An approval does NOT grant authority by itself."**
  - **"A matching approval is necessary but never sufficient for execution."**
- The Permission Engine independently establishes eligibility (step 7) before an approval has any effect (step 8).

**Policy change after grant, before execution (fail closed):**
- At step 8 the engine recomputes `policyFingerprint` and `bindingHash`. On any mismatch the approval becomes **INVALIDATED** (`approval_invalidated {reason, oldHash, newHash}`), and nothing executes.
- The step's outcome then depends on the new policy:
  - **new policy allows** (step 6) → runs as `allow`; the approval is invalidated or unused;
  - **new policy hard-denies** (step 5) → the task stays AWAITING_APPROVAL with `resume_rejected` (existing D2 behavior: no FAILED transition, no execution). The owner may cancel;
  - **still approval-eligible** → the task stays **AWAITING_APPROVAL**. Consistent with decision 2, **no new request is created automatically**. The owner must run `task request-approval <id> <step>` explicitly.
- The same rule applies to expiry: **expiry invalidates and never triggers an automatic re-request.**

**Only the first request is automatic:** when the engine first reaches an approval-eligible step, it records one PENDING request. After that, a new request is only ever created by the explicit CLI command.

## 7. Data provenance (general; v1 is minimal)

Provenance is **general and not AI-specific**. There is no `modelGeneratedArgument` flag.

**Origin labels (v1 vocabulary, closed set, versioned with the protocol):**
- `human_input`
- `task_definition`
- `model_output:<stepId>`
- `tool_output:<stepId>`
- `external_untrusted`: reserved; v1 MCP tool output is labeled `tool_output`
- `simulated:<stepId>`

**v1 representation:** per **top-level argument name**, a set of origin labels. Canonical form: a sorted, deduped string array (§5.5).

**Propagation (`$fromStep`):**
- a literal value gets `task_definition`;
- `{"$fromStep": s}` gets the label for step `s`'s kind (`model_output:s` or `tool_output:s`), plus `simulated:s` if `StepRecord.simulated` (ADR-015 P6).
- Transformations and combinations: v1 has only whole-value substitution, so the labels are exact. Future transformations must take the union of their input labels.

**Effect:**
- Provenance can **restrict eligibility, never grant authority**.
- **v1 rules:**
  - any `simulated:*` label → not approval-eligible (decision 5).
  - **Model-derived arguments (`model_output:*`) into Risk 2+ tools MAY be approvable** (owner, Q-E resolved), provided that:
    - the action is otherwise eligible;
    - the human explicitly approves the exact operation;
    - the provenance is visible in the request;
    - the provenance is bound into the approval.
  - Provenance can restrict but never grant. There is no `modelGenerated` flag; this is a general origin label.
- **Future policy example:** "This action may require human approval, but arguments originating from untrusted external content are not eligible for approval." Specified later; this ADR does not over-design it.
- The provenance labels are part of the binding (§5.5) and are always displayed.

## 8. Authorization provenance (IDEA-017)

**Goal:** be able to answer **"Why was this exact attempt allowed?"**

Each `step_dispatched` event, and each `step_finished` event for undispatched attempts, carries:

```
authorization: { decision, reason, riskLevel, autonomyLevel, policyFingerprint,
                 tool: {name, source, serverId, serverToolName, schemaHash},
                 argHash, provenance, approvalId|null, bindingHash|null }
```

- Task, step, and attempt come from the event itself.
- Time and order come from the event's `at` and its position in `events.jsonl`.
- To avoid duplicated state, approval details (approver, grant time) are **not** copied. They are obtained by joining on `approvalId` with the `approval_granted` event in the same log.

## 9. Lifecycle

| From \ To | PENDING | GRANTED | CONSUMED | REJECTED | REVOKED | EXPIRED | INVALIDATED |
|---|---|---|---|---|---|---|---|
| (none) | ✅ engine first reach / `request-approval` | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| PENDING | — | ✅ `task approve` (lock, hash prefix) | ❌ | ✅ `task reject` | ✅ task cancelled | ✅ `now ≥ expiresAt` | ✅ binding mismatch |
| GRANTED | ❌ | — | ✅ in the `step_dispatched` record | ❌ | ✅ `task revoke` / task cancelled | ✅ | ✅ binding mismatch / task COMPLETED or FAILED |
| CONSUMED, REJECTED, REVOKED, EXPIRED, INVALIDATED | ❌ | ❌ **never back to GRANTED** | ❌ | ❌ | ❌ | ❌ | ❌ (terminal) |

- When a task becomes **COMPLETED or FAILED**, every unused approval becomes unusable: it is recorded INVALIDATED (`task_finished`).
- **CANCELLED** revokes all outstanding approvals (`task_cancelled`).
- Expiry is evaluated lazily, at listing or use, against the injected clock, and recorded as `approval_expired`. The default is 15 minutes and the absolute maximum is 24 hours (`VANTA_APPROVAL_TTL_MS`, clamped to the range 60 s – 24 h).

```mermaid
stateDiagram-v2
    [*] --> PENDING: first eligible reach / explicit request-approval
    PENDING --> GRANTED: task approve (lock + hash prefix)
    PENDING --> REJECTED: task reject
    PENDING --> REVOKED: task cancelled
    PENDING --> EXPIRED: TTL
    PENDING --> INVALIDATED: binding mismatch
    GRANTED --> CONSUMED: step_dispatched record (fsync)
    GRANTED --> REVOKED: task revoke / cancelled
    GRANTED --> EXPIRED: TTL
    GRANTED --> INVALIDATED: binding mismatch / task finished
    CONSUMED --> [*]
    REJECTED --> [*]
    REVOKED --> [*]
    EXPIRED --> [*]
    INVALIDATED --> [*]
```

## 10. Persistence, consumption atomicity, crash/recovery

**Events:**
- `approval_requested {approvalId, stepId, attempt, envelope, bindingHash, display, expiresAt}`
- `approval_granted {approvalId, bindingHash, approver}`
- `approval_rejected {approvalId, approver, reason}`
- `approval_revoked {approvalId, approver|system, reason}`
- `approval_expired {approvalId}`
- `approval_invalidated {approvalId, reason, oldHash?, newHash?}`
- consumption = `step_dispatched { …, approvalId, bindingHash, authorization }`

**Decision: consumption and the 'sent' checkpoint are the SAME fsynced record.**
- The reducer marks the approval CONSUMED when it applies `step_dispatched`.
- Justification: there is no window in which the approval is consumed but the request status is unclear, and none in which the request was sent without consuming.
- The ADR-014 A1 invariant applies unchanged: **if the record cannot be durably persisted, the external request MUST NOT be sent**, and the approval remains GRANTED.

| Crash point | Durable state | Recovery |
|---|---|---|
| Before consumption (no `step_dispatched`) | approval GRANTED; intent may be open without dispatch | ADR-014 recovery → PAUSED (known not sent). `task resume` re-runs steps 1–11. The **same** approval may be used if it is still GRANTED, unexpired, and the binding matches (it was never consumed). Otherwise the task stays AWAITING_APPROVAL with no auto re-request |
| "After consumption but before the tool request" | **this window does not exist**: consumption *is* the sent record | — |
| Torn `step_dispatched` (crash during the write) | trimmed by C1 tail repair (ADR-015) | as "before consumption": nothing was sent, approval still GRANTED |
| After the durable sent checkpoint, outcome unknown (crash, timeout, transport drop, cancel after send) | approval CONSUMED; `step_dispatched` exists | **BLOCKED with `outcomeUnknown: true`, regardless of idempotency.** The approval cannot unblock or replay BLOCKED. A **new approval cannot override the unknown-outcome boundary**. Idempotency does **not** create a recovery/re-execution path for approval-authorized attempts; any future recovery mechanism (e.g. IDEA-009) must be separately designed and approved |
| Sent, then a known outcome (`isError` reply = known failure) | CONSUMED | FAILED (existing policy). Any retry that policy might permit is a new attempt with its own authorization and, where required, its own approval |

### 10.1 Authoritative O-1 decision: ADR-014 Addendum A4

ADR-014 Addendum A4 (owner-approved 2026-10-07) is the **authoritative** O-1 decision. This ADR defers to it:

> "Once a durable dispatch boundary has been crossed and the external outcome cannot be established, the task enters BLOCKED with outcomeUnknown: true, regardless of tool idempotency. Idempotency does not authorize replay or recovery."

Consequences for scoped approvals:
- Known failure → may retry per existing policy, with a new authorization and, where required, a new approval.
- Known success → continue.
- Unknown outcome after dispatch → BLOCKED, for every tool, approval-authorized or not.
- No approval can unblock or replay BLOCKED. Any future recovery mechanism requires separate architectural approval.

**Known implementation deviation (not architecture).** The following describes current code that does **not** conform to A4. It is not intended behavior, and nothing in this ADR relies on it. Verified on `main` @ `4950b36`:
- `src/tasks/engine.ts:276-278`: crash recovery re-runs a dispatched idempotent step (→ PAUSED; `task resume` re-executes).
- `src/tasks/engine.ts:527-528`: a timeout or exception after dispatch of an idempotent tool counts as `retry`.
- `src/tasks/engine.ts:518-519`: a cancel after dispatch of an idempotent tool is recorded as CANCELLED, not BLOCKED.

The conforming runtime change is a separate, owner-gated change (see B4, §22).

Verbatim: **"Once an external side effect may have occurred and the outcome cannot be safely established, the task becomes BLOCKED and must not retry or replay the operation."** No approval overrides this.

## 11. Concurrency

Invariant, verbatim: **"An approval can transition from GRANTED to CONSUMED exactly once, and that transition must be atomic with respect to competing task execution."**

**Mechanism:** the existing per-task single-writer lock (`src/tasks/lock.ts`, `FileTaskStore.acquire`).
- Only the lock owner appends events. Consumption happens only inside the lock owner's `onDispatch`.
- The reducer rejects a `step_dispatched` that references a non-GRANTED approval.

| Scenario | Outcome |
|---|---|
| Consumption persistence fails (append or fsync throws) | the hook throws → request not sent, approval stays GRANTED, attempt is a known pre-send failure |
| Crash just before consumption is recorded | see §10: nothing sent, approval GRANTED |
| Crash just after it is recorded | CONSUMED and sent → §10 "after sent" |
| Another process tries the same approval concurrently | it cannot acquire the lock (`TaskLockedError`, exit 7). After release it reloads the log, sees CONSUMED, and refuses |
| CLI grant while the engine runs | impossible by construction: grant requires the task to be AWAITING_APPROVAL, which is not running, and requires the lock. If the lock is held, the grant is refused |
| Two CLIs grant at once | serialized by the lock. The second sees GRANTED and, with a different nonce, its hash prefix no longer matches a PENDING request → refused |

**The task lock is part of the authorization boundary** (owner decision 6).

## 12. Dry-run

- Simulated execution is not real; simulated success is not real success; simulated output is not authorization material.
- **Approval requests are refused while dry-run is enabled for the tool** (`DefaultToolOrchestrator` `dryRun` and risk > 0). No PENDING request is created; the status shows why.
- Arguments carrying `simulated:*` provenance are **not approvable** in v1.
- Approvals are **not** "real approvals with a dry-run bit"; dry-run is deliberately not a hash field.

## 13. Task-state interactions

| State | Interaction |
|---|---|
| AWAITING_APPROVAL | holds at most one live (PENDING or GRANTED) approval for the pending step. `task approve` grants it; **granting does not resume** (decision: grant and resume are separate explicit commands; no `--resume` flag in v1). Only `task resume` (with full re-evaluation, §4) moves AWAITING_APPROVAL → EXECUTING |
| EXECUTING | approval commands are refused (lock held / state) |
| PAUSED | approvals are not consulted until resume; expiry still runs |
| BLOCKED | **an approval never unblocks BLOCKED** (IDEA-009 is separate); approval commands are refused |
| CANCELLED | outstanding approvals → REVOKED |
| COMPLETED / FAILED | unused approvals → INVALIDATED (unusable) |

Granting an approval never converts any other state into an executable one.

## 14. Local trust model (owner decision 7)

- **No HMAC or signing in v1.** A user or process with equivalent filesystem authority over Vanta's local task and approval storage (`VANTA_DATA_DIR/tasks`) is **inside the trusted boundary**. It can forge or manipulate records. That is **outside the v1 threat model**.
- What v1 protects against:
  - the model;
  - tool and MCP outputs;
  - external content;
  - stale or mistaken approvals;
  - replay and substitution through Vanta's own code paths.
- **Approver identity** is recorded as `{kind:"local_cli", user, host, pid}` for audit, not authentication.
- **Signing and authentication become a future requirement** if Vanta becomes multi-user, remotely accessible, network-exposed, distributed, or operated by mutually untrusted principals.

## 15. Threat model

| Threat | Mitigation |
|---|---|
| Replay | single-use; CONSUMED terminal; consumption inside the sent record; reducer refuses reuse |
| Substitution (tool/server/schema) | tool identity + `schemaHash` in the envelope; registry rejects duplicate names |
| Argument mutation after approval (incl. upstream `$fromStep`) | hash over the final resolved args, recomputed at step 8 |
| Stale approval | TTL (15 min default, 24 h max); expiry invalidates; no auto re-request |
| Task/step/attempt confusion | identities in the envelope; approvals are stored in the task's own log |
| Privilege escalation through approval | hard denials non-overridable; ceiling default 2, absolute 3; risk 4 never; approval never changes autonomy |
| Model-originated approval | only the CLI creates or grants approvals; no tool or model path to approval events |
| Prompt injection aimed at the approver | canonical args shown with escapes (non-ASCII, control, bidi characters as `\uXXXX`) and provenance labels; hash prefix required |
| Provenance manipulation | provenance computed from the immutable step list and source step kind, never from content |
| Concurrent execution | per-task lock; atomic consumption (§11) |
| Crash/recovery races | §10; C1 repair; sent invariant |
| Tampering (event log / files) | out of the v1 threat model (§14) |
| TOCTOU approval → execution | binding and policy recomputed at step 8 inside `invoke()`, immediately before schema validation and dispatch |
| Policy change between approval and use | `policyFingerprint` mismatch → INVALIDATED (§6) |

## 16. CLI (mock, not implemented)

```
vanta task approvals [id]                       # list PENDING/GRANTED (+ recent terminal) per task
vanta task request-approval <id> <step>         # explicit new request (after expiry/invalidation)
vanta task approve <id> <step> --hash <prefix>  # ≥ 8 hex chars; requires lock and AWAITING_APPROVAL
vanta task reject  <id> <step> [--reason ...]
vanta task revoke  <id> <approvalId>
vanta task resume  <id>                         # separate, explicit; full re-evaluation
```

A request displays:
- tool, server and source;
- risk and the ceiling;
- idempotency;
- the schema hash and a schema-validation result (informational);
- canonical args with escapes;
- per-argument provenance labels;
- the full hash and a 12-character prefix;
- expiry;
- the policy context summary.

There is no `--all` and no `--yes`. Risk 4 and dry-run requests are refused with an explanation.

**P4 (owner decision 9):** these commands must use the single shared security setup (IDEA-019). The CLI must not create a second, divergent wiring path.

## 17. Implementation stages (each needs separate authorization; tests before the next)

| Stage | Content | Exit criteria |
|---|---|---|
| 0 | **P4 shared security setup:** one composition root for registry, gateway, permissions, orchestrator, engine; all CLI entry points use it | architecture test: a single wiring path (SA-79) |
| 1 | Approval data/event model + **canonicalization module + vectors** (pure; no authority change) | SA-1…SA-24 |
| 2 | Permission Engine integration (`allow_with_approval`, eligibility, ceiling, policy fingerprint) | SA-25…SA-36, SA-64…SA-71 |
| 3 | CLI lifecycle (`approvals`, `request-approval`, `approve`, `reject`, `revoke`), lock-taking | SA-37…SA-48, SA-78 |
| 4 | Atomic consumption + execution integration (`step_dispatched` carries consumption) | SA-49…SA-63 |
| 5 | Authorization/audit provenance (IDEA-017) and v1 provenance labels | SA-72…SA-77 |

**Non-goals (owner list, verbatim):** autonomous loops, dynamic planning, parallel exec, background workers, multi-agent, DB migration, memory, model routing, MCP gateway/config, automatic autonomy escalation.

## 18. Test matrix (security-critical; hermetic: temp dir, FakeClock, fake executors, in-memory MCP)

**Hash / canonicalization (Stage 1)**

| ID | Case | Expected |
|---|---|---|
| SA-1 | reordered object keys | same hash |
| SA-2 | `1` vs `1.0` vs `1e0` | same |
| SA-3 | omitted key vs explicit `null` | different |
| SA-4 | NFC vs NFD strings | different (no normalization) |
| SA-5 | lone high/low surrogate | rejected |
| SA-6 | escape-style variants of the same string (`"\u0041"` vs `"A"`) | same |
| SA-7 | control characters / U+2028 serialization per RFC 8785 | exact bytes |
| SA-8 | `-0` | canonicalizes to `0` |
| SA-9 | magnitude ≥ 2^53 | rejected |
| SA-10 | NaN / ±Infinity | rejected |
| SA-11 | duplicate keys in a task-definition file | rejected at parse |
| SA-12 | undefined / function / BigInt / Date / Buffer / Map / cycle | rejected |
| SA-13 | depth/size/member limits | rejected beyond limits |
| SA-14 | schema change | different `schemaHash` → different binding |
| SA-15 | policy-fingerprint change (each field) | different |
| SA-16 | provenance change | different |
| SA-17 | protocol/version change | different |
| SA-18 | semantically different args (e.g. `"1"` vs `1`, `[1,2]` vs `[2,1]`) | different |
| SA-19 | RFC 8785 conformance vectors (in profile) | byte-exact |
| SA-20 | worked example (§5.6), frozen regression vector | `1576c5f3…41c3` |
| SA-21 | property: permutation invariance | holds |
| SA-22 | property: distinct generated values → distinct bytes | holds |
| SA-23 | schema defaults not applied before hashing | hashed args == sent args |
| SA-24 | lifecycle reducer: every illegal transition in §9 | throws; terminal never → GRANTED |

**Approval isolation and policy (Stage 2)**

| ID | Case | Expected |
|---|---|---|
| SA-25 | wrong task | not honored |
| SA-26 | wrong step | not honored |
| SA-27 | wrong tool / server | not honored |
| SA-28 | wrong schema | INVALIDATED |
| SA-29 | wrong args | INVALIDATED |
| SA-30 | wrong risk | INVALIDATED |
| SA-31 | wrong idempotency | INVALIDATED |
| SA-32 | wrong policy fingerprint | INVALIDATED; task stays AWAITING_APPROVAL; no auto request |
| SA-33 | wrong provenance | INVALIDATED |
| SA-34 | expired | not honored; no auto re-request |
| SA-35 | revoked / rejected / consumed / invalidated | not honored |
| SA-36 | policy now allows (autonomy raised) | runs as `allow`; approval not consumed |

**CLI lifecycle (Stage 3)**

| ID | Case | Expected |
|---|---|---|
| SA-37 | first eligible reach | exactly one PENDING |
| SA-38 | approve with a matching prefix | GRANTED; task still AWAITING_APPROVAL (no auto-resume) |
| SA-39 | prefix mismatch / < 8 characters | refused |
| SA-40 | reject | REJECTED; nothing executes |
| SA-41 | revoke a GRANTED approval | REVOKED |
| SA-42 | `request-approval` after expiry | new PENDING with a new nonce |
| SA-43 | approve while the task lock is held | refused (exit 7) |
| SA-44 | approve on a non-AWAITING_APPROVAL state | refused |
| SA-45 | approve on BLOCKED | refused |
| SA-46 | cancel the task | outstanding → REVOKED |
| SA-47 | task COMPLETED/FAILED | unused → INVALIDATED |
| SA-48 | approver identity recorded | present |

**Atomic consumption, concurrency, crash (Stage 4)**

| ID | Case | Expected |
|---|---|---|
| SA-49 | matching approval → resume | 1 executor call; `step_dispatched` contains `approvalId`; state CONSUMED |
| SA-50 | second use after consumption | refused |
| SA-51 | two consumers race (two engines, one lock) | exactly one dispatch; the other gets `TaskLockedError` and then sees CONSUMED |
| SA-52 | consumption-record write fails | nothing sent; approval GRANTED |
| SA-53 | crash before consumption | recovery PAUSED; resume uses the same approval once |
| SA-54 | torn `step_dispatched` | C1 repair; nothing sent; GRANTED |
| SA-55 | crash after the sent record (non-idempotent **and** idempotent tool) | BLOCKED + `outcomeUnknown`; no re-execution; approval not reusable |
| SA-56 | ambiguous outcome (timeout / transport drop after send), non-idempotent and idempotent | BLOCKED |
| SA-57 | idempotent tool, approval-authorized, timeout after send | BLOCKED, not `retry`; no automatic re-execution |
| SA-58 | known pre-send failure | approval not consumed; usable once |
| SA-59 | `invalid_arguments` (schema) with an approval | not consumed; nothing sent |
| SA-60 | `isError` after an approved send | FAILED; consumed; no retry |
| SA-61 | resume after crash with an expired approval | AWAITING_APPROVAL; no auto request |
| SA-62 | sent invariant: consumption persisted before `callTool` | ordering asserted |
| SA-63 | grant happens only while not running | asserted |

**Security boundaries (Stage 2)**

| ID | Case | Expected |
|---|---|---|
| SA-64 | denylisted + matching approval | denied |
| SA-65 | not in allowlist | denied |
| SA-66 | unknown tool | denied |
| SA-67 | unclassified tool | denied |
| SA-68 | risk 4 | never approvable |
| SA-69 | risk 3 with the ceiling at 2 | not approvable |
| SA-70 | ceiling configured > 3 | clamped to 3 |
| SA-71 | approval never changes autonomy (config/state unchanged) and never authorizes a retry | asserted |

**Provenance and dry-run (Stage 5 / 2)**

| ID | Case | Expected |
|---|---|---|
| SA-72 | literal args | `task_definition` labels |
| SA-73 | `$fromStep` from a model step | `model_output:<id>` |
| SA-74 | `$fromStep` from a tool step | `tool_output:<id>` |
| SA-75 | from a simulated step | not approvable |
| SA-76 | mixed args (literal + model + tool) | per-argument labels, bound and displayed |
| SA-77 | authorization record answers "why allowed" (decision, risk, autonomy, approvalId, fingerprint, tool, argHash, provenance) from the log | asserted |
| SA-78 | dry-run active | approval request refused; no PENDING |

**Scope and wiring**

| ID | Case | Expected |
|---|---|---|
| SA-79 | (Stage 0) P4: every interface uses the shared setup | architecture test |
| SA-80 | (Stage 2) Phase 1 `runTurn` | no approval path; `approval_required` unchanged |
| SA-81 | (Stage 2) model output containing approval-like text/JSON | no effect |
| SA-82 | (Stage 4) idempotent step BLOCKED after sent; `request-approval` + `approve` + `resume` attempted | request refused (state BLOCKED); 0 additional executor calls |
| SA-83 | (Stage 2) unrelated policy change (another tool's allow/deny entry, another MCP server's config) | `policyFingerprint` unchanged; approval stays valid |
| SA-84 | (Stage 2) relevant change (this tool's allow/deny, risk, idempotency, autonomy, ceiling, `policyVersion`) | INVALIDATED (one case per field) |
| SA-85 | (Stage 2/5) `model_output` args into a risk-2 tool | approvable; provenance displayed and bound; changed provenance → INVALIDATED |
| SA-86 | (Stage 1) architecture: production code never imports `canonicalize` (dev/test reference only) | static test |

Counts:
- canonicalization 24;
- isolation/policy 12;
- CLI lifecycle 12;
- consumption/concurrency/crash 15;
- security boundaries 8;
- provenance/dry-run 7;
- scope/wiring 3;
- Revision 3 additions (SA-82…SA-86) 5.

**Total: 86.** All 31 cases from revision 1 are kept, renumbered into these categories.

## 19. Security invariants

1. An approval does NOT grant authority by itself.
2. A matching approval is necessary but never sufficient for execution.
3. The Permission Engine is the sole authority and is pure. Only it returns `allow_with_approval`.
4. An approval never overrides a hard denial, the denylist, a missing allowlist entry, an unknown or unclassified tool, or any other non-overridable restriction.
5. Approvable risk ≤ ceiling (default 2, absolute 3). Risk 4 is never approvable in v1.
6. One approval authorizes exactly one execution attempt of exactly one task step's exact action under its granted authorization context.
7. An approval can transition from GRANTED to CONSUMED exactly once, and that transition must be atomic with respect to competing task execution.
8. Consumption is recorded in the same durable record as the 'sent' checkpoint. If that record cannot be persisted, the request is not sent.
9. Once an external side effect may have occurred and the outcome cannot be safely established, the task becomes BLOCKED and must not retry or replay the operation.
10. No approval authorizes a retry, including for idempotent tools.
10a. (ADR-014 A4) Once `step_dispatched` exists for any tool step and the outcome cannot be established, the task is BLOCKED with `outcomeUnknown: true`, regardless of tool idempotency. Idempotency does not authorize replay or recovery. No approval (existing or new) can unblock, replay, or override the unknown-outcome boundary. Uncertain external side effects are never automatically replayed.
10b. If changing policy could change authorization for this exact operation, the approval must become invalid.
10c. Granting an approval never resumes a task; only an explicit `task resume` (with full re-evaluation) can.
11. Expiry, revocation, rejection, invalidation, and consumption are terminal. No automatic re-request follows.
12. Every bound field is recomputed at consumption. Any mismatch → INVALIDATED and no execution.
13. Provenance can restrict eligibility, never grant authority.
14. Increasing autonomy never increases authority, and an approval never changes autonomy, risk, allowlist, denylist, or idempotency.
15. Approvals exist only for Task Engine tool steps, and are created or granted only through the CLI under the task lock.
16. Dry-run and approval are separate. No approvals while dry-run applies; simulated output is never authorization material.
17. Canonicalization is deterministic, versioned, domain-separated, and fails closed on any value outside the profile.

## 20. Proposed TypeScript structures (documentation only)

```ts
type ApprovalState = "PENDING" | "GRANTED" | "CONSUMED" | "REJECTED" | "REVOKED" | "EXPIRED" | "INVALIDATED";
type OriginLabel = "human_input" | "task_definition" | `model_output:${string}` | `tool_output:${string}`
                 | "external_untrusted" | `simulated:${string}`;
interface ToolIdentity { name: string; source: "native" | "mcp"; serverId: string | null; serverToolName: string | null; schemaHash: string; }
interface PolicyProjection { policyVersion: 1;
  tool: { name: string; source: "native" | "mcp"; serverId: string | null; serverToolName: string | null };
  toolRule: { denylisted: boolean; allowlistMode: "unrestricted" | "restricted"; allowlisted: boolean | null };
  classification: { riskLevel: RiskLevel; classified: boolean; idempotent: boolean };
  autonomy: { level: AutonomyLevel }; approval: { maxRisk: 0 | 1 | 2 | 3 };
  globalRestrictions: { approvalAbsoluteMaxRisk: 3; riskFourApprovable: false; unknownToolsDenied: true; unclassifiedToolsDenied: true }; }
interface ApprovalEnvelope { protocol: "vanta-approval"; version: 1; task: { taskId: string }; step: { stepId: string; attempt: number };
  tool: ToolIdentity; args: Record<string, JsonValue>; riskLevel: RiskLevel; idempotent: boolean;
  policyFingerprint: string; provenance: Record<string, OriginLabel[]>; requestNonce: string; }
interface ApprovalRecord { approvalId: string; state: ApprovalState; stepId: string; attempt: number;
  envelope: ApprovalEnvelope; bindingHash: string; requestedAt: number; expiresAt: number;
  approver?: { kind: "local_cli"; user: string; host: string; pid: number }; reason?: string; }
// Permission Engine (additive)
interface ApprovalCandidate { approvalId: string; state: ApprovalState; bindingHash: string; expiresAt: number; taskId: string; stepId: string; attempt: number; }
interface PermissionRequest { /* existing */ approvalContext?: { candidate?: ApprovalCandidate; recomputedBindingHash: string; now: number;
  approvalMaxRisk: 0 | 1 | 2 | 3; provenance: Record<string, OriginLabel[]>; dryRunActive: boolean }; }
type PermissionDecision = /* existing */ | { kind: "allow_with_approval"; approvalId: string; reason: "scoped_approval" };
```

## 21. Owner resolutions and remaining open items

**Resolved by the owner (2026-10-07):**
- **Q-A:** `canonicalize@5.1.0` YES, as a pinned dev/test reference only (§5.7).
- **Q-B:** a minimal per-operation policy projection (§5.4).
- **Q-C:** applicable autonomy is included in the projection.
- **Q-D:** TTL default 15 min, max 24 h, **min 60 s** (clamped).
- **Q-E:** model-derived args into Risk 2+ may be approvable with visible, bound provenance (§7).

**O-1: resolved by ADR-014 Addendum A4** (owner-approved 2026-10-07). An unknown outcome after dispatch is BLOCKED regardless of idempotency (§10.1).

**Still open:** none at the design level.

## 22. Remaining implementation blockers

- **B1:** Stage 0 (P4) must merge before any approval code.
- **B2:** a duplicate-key-rejecting JSON parser for task definitions. A choice is needed: a small in-repo strict parser vs a library. *Recommend in-repo, with tests.*
- **B3:** owner sign-off on the canonical profile (§5) and the worked-example bytes, which become a frozen conformance vector.
- **B4:** The runtime code change that brings the task engine into conformance with ADR-014 A4 must land before or with Scoped Approvals Stage 4.

**Architectural vs implementation:**
- No **architectural** blockers remain (O-1 resolved by ADR-014 A4).
- **Implementation prerequisites:** B1 (Stage 0 merged), B2 (strict parser), B3 (profile and frozen-vector sign-off), B4 (A4 runtime conformance before or with Stage 4), plus separate authorization for each stage.

## 23. Readiness

The design is complete and accepted in principle. **Implementation is not authorized.** Implementation requires per-stage owner approval, beginning with Stage 0 (P4).
