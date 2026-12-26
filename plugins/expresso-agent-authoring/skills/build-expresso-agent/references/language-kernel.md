# Expresso language kernel

Each file contains one workflow. This example uses the bundled synthetic
catalog. It validates the proposed amount and recipient before issuing a refund.

```expresso
workflow RefundCase {
  input { case_id: string customer_id: string remaining_paid: integer }
  grants { ai.propose_refund payments.refund payments.lookup_refund }

  let proposal = observe "quote" ai.propose_refund { case_id: input.case_id }
  let amount = validate proposal {
    require proposal.customer_id == input.customer_id
    require proposal.amount > 0
    require proposal.amount <= input.remaining_paid
    return proposal.amount
  }

  action "refund" payments.refund {
    identity input.case_id
    recovery reconcile
    input { refund_id: input.case_id amount: amount customer_id: input.customer_id }
  }
}
```

## Constructs

- `observe` obtains an externally determined result. The result is journalled
  before later steps may use it and carries uncertain provenance.
- `validate` runs deterministic `require` expressions and returns an untainted,
  stable value when every requirement succeeds. Validate each observation
  separately before combining their returned values.
- `action` requests an external state change. It requires a stable label,
  provider identity, untainted input, a declared grant, and recovery matching
  the provider catalog.

Declare input and grants before the first statement. Use unique bindings and
field names. Supported input types are `string`, `integer`, `boolean`, `secret`, and `any`.
Supported values are strings, safe integers, booleans, records, references, and
comparisons using `==`, `!=`, `<`, `<=`, `>`, or `>=`.

There are no imports, arbitrary calls, mutation, exceptions, loops,
concurrency, filesystem, network, clock, randomness, processes, reflection, or
dynamic evaluation.

## Identity and grants

Every observe/action label must be a unique string literal. Every action also
has a provider identity derived from workflow input or validated data. It may
not depend directly on observed data.

The `grants` block lists every observation, action, and reconciliation
operation the workflow requests. It does not itself confer runtime authority.

## Diagnostics

- `VERIFIED` means the source is admissible and executable against the catalog.
- `ADMISSIBLE BUT BLOCKED` means the source is reviewable but cannot execute,
  commonly because recovery is unknown.
- `REJECTED` means one or more language or semantic invariants failed.

Use `--json` for structured diagnostics.
