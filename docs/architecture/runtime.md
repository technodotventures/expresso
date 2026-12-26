# Runtime architecture

## Trust zones

A production Expresso deployment has three zones:

```text
open agent zone
  flexible reasoning and code generation
  no consequential credentials or provider egress
              |
              v
workflow zone
  verified IR, no ambient powers
              |
              v
trusted provider zone
  least-privilege operation handlers
  credentials and controlled egress
```

The reference runtime implements the workflow state machine and synthetic
provider zone in one process. A production host must enforce operating-system
isolation around that runtime boundary.

## Execution lifecycle

At load:

1. Validate IR structure.
2. Re-run semantic checks.
3. Compare required operations with host grants.
4. Reject blockers and errors.

At runtime:

1. Bind durable workflow input.
2. Replay or commit observations.
3. Execute deterministic requirements.
4. Evaluate and freeze action identities and input in `ActionPlanned`.
5. Record dispatch, then call the trusted provider handler.
6. Append completion, failure, or an unknown outcome with an explicit reason.
7. On resume, recover from the frozen plan.

## Journal state machine

```text
Observation
  absent -> ObservationPlanned -> ObservationCommitted
                              \-> pending -> repeat/manual

Action
  absent -> ActionPlanned -> ActionDispatched -> ActionCompleted
                                            \-> ActionFailed
                                            \-> ActionOutcomeUnknown (reason required)
                                                -> reconcile/retry/manual
```

Planning occurs before dispatch. Observation input and recovery, plus action
provider identity, input, recovery mode and lookup operation, are immutable.
The runtime rechecks plans even for committed observations and completed actions.
Keep the plans with their results when persisting or restoring a journal.
Each plan records an `executionHash` over the executable steps, input schema,
input values and the identity and recovery contracts used by those steps.
This binds the unplanned remainder of a workflow as well as its completed
prefix. Moving source lines or reordering record keys preserves the hash.
The hash detects accidental drift. The host still needs to protect journal
integrity and treat the hash as sensitive when inputs contain secrets.

Resume with the original workflow and durable input. A missing or mismatched
hash stops replay with `R006_EXECUTION_DRIFT`. Finish older in-flight runs
on their original runtime before upgrading. Never restart an uncertain effect
under a new execution ID to work around a mismatch.

The host supplies an ordered `snapshot(executionId)` and an `append(event)`
that resolves only after durable commit. Both methods may be asynchronous.
An external journal must make each committed write immediately visible. The
runtime reads the execution back after each successful append and checks
that all prior events are unchanged and the new payload matches exactly.
Storage may add `recordedAt` and a strictly increasing positive integer
`sequence`. This costs one full execution snapshot per append. A consistent
readback cannot prove durability or detect an empty or stale initial snapshot.

The in-memory journal indexes each execution and returns detached copies.
It checks the expected event count on append without rereading the history.
Calling `snapshot()` without an ID returns all entries. Before calling a
provider the runtime checks that the recorded sites for this execution match
the workflow in order. Renaming, removing or reordering a planned site fails
replay. The result contains only the current execution's events, even if the
journal holds several executions.
The runtime rejects overlapping attempts for the same journal object and execution
ID. Multi-process hosts must enforce exclusive ownership in durable storage.

The in-memory journal is deterministic and testable but not crash-safe. A
production journal needs transactional append, durability, integrity controls,
secret redaction, and retention policy.

The runtime awaits each write before proceeding. A failed dispatch write
prevents the provider call. If a completion write fails, the runtime checks
the journal for a committed completion before recording an unknown outcome.
Direct success and failure must follow a dispatch. Every completion requires a
receipt in the language's value domain, including a completion recovered by
lookup or by an operator. Missing, cyclic and non-finite values cannot serve
as receipts. If the journal goes offline while
recording an uncertain outcome, the caller still receives
`OutcomeUnknownError` with both causes. Resume against the durable journal
when storage is available.

## Recovery

Before dispatching an action, the runtime checks for handlers for all
unplanned operations and their lookups. A missing handler for a later step
can therefore stop execution before the first consequential effect. Replaying
a completed action or recovering it by lookup does not require its original
dispatch handler. Each required handler is resolved once per execution.
Handlers and journal readers return plain data or a Promise. The runtime
validates synchronous data before it can invoke any `then` accessor.

For a pending action:

- `idempotent_retry` redispatches the frozen plan with identical identities;
- `reconcile` calls the catalog's observation and records a recovered
  completion for `{ found: true, result }` with a valid receipt.
  Only `{ found: false }` permits redispatch. Extra fields, including errors
  and hidden fields, make the reply inconclusive and leave the plan pending;
- `manual` stops;
- `unknown` never reaches execution because load verification blocks it.

A missing or malformed reply, or a failed query, records
`ActionOutcomeUnknown` and stops. The reason survives in the journal, including
when a manual-recovery action stops a later resume. Repeated stops with the
same reason do not append duplicate unknown entries.

The synthetic refund provider deliberately performs the action and then loses
its response. Resume performs authoritative lookup and completes without a
second dispatch.

## Authority

Workflow `grants` are requests. The trusted host supplies an independent set of
runtime grants. The runtime requires both.

Provider handlers must also be least-privilege. A refund handler should not hold
email or CRM authority. Provider-to-provider effects must be separate actions or
explicit compound contracts; otherwise the trusted provider becomes a confused
deputy.

## Non-bypassability

The language cannot establish whole-system exclusivity. Production deployment
must prove:

- open agents do not receive consequential credentials;
- raw provider SDKs are absent from workflow code;
- protected provider endpoints are unreachable from open/workflow zones;
- action-host identities are separately scoped;
- metadata services cannot mint broader credentials;
- provider implementations cannot call undeclared consequential providers.

Until these checks pass, Expresso can verify a workflow but cannot claim it is
the only path to the provider.
