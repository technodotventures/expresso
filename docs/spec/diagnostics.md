# Diagnostic catalog

Codes are stable interfaces for people, tests, and AI repair adapters.

## CLI

`CLI001` reports command arguments and file access errors in JSON mode.

## Parser

| Code | Meaning |
|---|---|
| `P001` | Unterminated string |
| `P002` | Unsupported operator |
| `P003` | Unexpected character |
| `P004`–`P005` | Unsupported escape or unsafe integer |
| `P100`–`P108` | Invalid or unsupported grammar shape |
| `P109`–`P113` | Late declaration, duplicate field, invalid type, repeated action property or excessive nesting |

## Provider catalog

| Code | Meaning |
|---|---|
| `C001`–`C003` | Invalid catalog envelope |
| `C004` | Invalid operation kind |
| `C005`–`C008` | Missing or invalid recovery metadata |
| `C009` | Action capability missing |
| `C010` | Provider identity metadata missing |
| `C011`–`C012` | Invalid reconciliation operation |

## Source semantics

| Code | Meaning |
|---|---|
| `E100` | Duplicate stable operation label |
| `E101` | Unknown provider operation |
| `E102` | Observation/action kind mismatch |
| `E103` | Operation absent from declared grants |
| `E104` | Empty operation label |
| `E106` | Reconciliation grant missing |
| `E109` | Reserved or duplicate binding |
| `E110` | Unknown value |
| `E111` | Invalid or unsupported expression node |
| `E112` | Incompatible ordering operands |
| `E113` | Malformed program supplied to the library |
| `E200` | Validation has no deterministic requirement |
| `W200` | Validation source is already untainted |
| `E201` | Action provider identity missing |
| `E202` | Provider identity is tainted or unstable |
| `E203` | Observed data reaches action input |
| `E204` | Recovery mode missing or invalid |
| `E205` | Recovery contradicts provider contract |
| `B206` | Recovery unknown; execution blocked |
| `E207` | Action input missing |
| `E208` | Validation returns a different unvalidated observation |
| `E209` | Requirement cannot produce a boolean |

## Runtime IR

| Code | Meaning |
|---|---|
| `I001`–`I005` | Invalid IR envelope |
| `I006`–`I015` | Invalid step shape or structural identity |
| `I016`–`I018` | Invalid schema, validation result or provider input expression |
| `IR_E…` | Source semantic rule failed during re-verification |
| `I100` | Trusted host did not grant required operation |
| `I101` | Trusted host runtime grants were not supplied |

## Execution

| Code | Meaning |
|---|---|
| `R001_IR_REJECTED` | Runtime verifier rejected IR |
| `R002_EXECUTION_ID` | Durable execution ID missing or ambiguous |
| `R003_JOURNAL` | Missing or inconsistent journal |
| `R004_INPUT` | Workflow input violates the declared schema |
| `R005_IN_PROGRESS` | Concurrent run on the same journal and execution ID |
| `R006_EXECUTION_DRIFT` | A plan is missing its execution hash or the workflow, input or provider contract has changed |
| `R100_VALIDATION_FAILED` | Requirement failed or comparison types differed |
| `R101_REFERENCE` | Reference does not resolve to an own field |
| `R102_RECORD_LIMIT` | Constructed record exceeds the nesting or shared data expansion limit |
| `R200_IDENTITY_DRIFT` | Provider identity differs from frozen plan |
| `R201_MANUAL_RECOVERY` | Pending action requires an operator |
| `R202_OBSERVATION_PLAN_DRIFT` | Observation operation, recovery, or input differs from its frozen plan |
| `R203_OBSERVATION_RECOVERY` | Pending observation is not safe to repeat automatically |
| `R204_ACTION_PLAN_DRIFT` | Action operation or recovery differs from its frozen plan |
| `R205_ACTION_INPUT_DRIFT` | Action input differs from its frozen plan |
| `R300_PROVIDER_UNAVAILABLE` | Trusted host has no implementation |
| `R301_PROVIDER_RESULT` | Invalid provider result or inconclusive reconciliation |
| `R302_IDENTITY_CONFLICT` | Synthetic provider identity already used with different input |
| `R303_PROVIDER_INPUT` | Invalid input or identity for a synthetic operation |
| `R_OUTCOME_UNKNOWN` | Dispatch may have completed; recover on resume |

Changing the meaning of a published code requires an ADR or a new code. Wording
may improve as long as machine-repair meaning remains compatible.
