# Recovery and review

## Recovery modes

Use the recovery mode supported by the provider contract.

- `idempotent_retry` requires evidence of provider deduplication for the same
  identity.
- `reconcile` queries an authoritative observation. Only `{ found: false }`
  permits redispatch. A positive result must include the receipt. An
  inconclusive lookup leaves the outcome unknown.
- `manual` requires an operator to determine the outcome.
- `unknown` blocks execution.

The workflow declaration must exactly match the provider catalog. If evidence
is absent, keep recovery `unknown` and report the blocked assumption.

## Review checklist

For every observation:

- Is the operation a read or externally determined judgment?
- Is its result sensitive?
- What happens when the provider returns but the result is not committed?

For every action:

- What external state changes?
- Is its stable label unique?
- Is provider identity derived only from input or validated data?
- Does action input pass through deterministic validation when it uses observed
  data?
- Does recovery match catalog evidence?
- Is the reconciliation operation granted when required?

For the workflow:

- Does the source declare every provider operation?
- Are approvals and manual recovery points explicit?
- Which business-policy checks remain assumptions?
- Which provider guarantees are documentation-backed, conformance-tested, or
  still unknown?

Compiler verification does not prove observation truth, business-policy
completeness, provider honesty, credential isolation, or deployment approval.
