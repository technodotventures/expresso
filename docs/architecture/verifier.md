# Verifier architecture

## Verification is re-entrant

Verification is not a one-time pipeline stage. The same safety-critical
properties are checked at two trust boundaries:

```text
source -> parser -> source verifier -> compiler -> IR
                                                |
                                         runtime verifier
                                                |
                                         execution engine
```

The library checks the shape of caller-supplied syntax trees before analysis.
Syntax trees and IR must contain plain JSON data. Verification rejects hidden
fields, getters, proxies, sparse arrays and cycles.

Each host data object, including each individual journal event, may nest
up to 256 containers. This leaves room for the syntax tree around the
language's 64 record levels. For shared objects, JSON serialization expands
each repeated reference. The verifier limits the extra copies to 1,000,000
values and 16,777,216 UTF-16 code units in keys and strings combined.
Independent subtrees read from JSON do not count as repeated references.

The CLI and experiment runner share the same parser and source checker.
Source verification provides fast diagnostics and AI repair signals. Runtime
verification provides the guarantee against malformed, hand-written, stale, or
tampered IR.

## Source verifier

The source verifier:

- resolves operations against the provider catalog;
- enforces observation/action kind;
- checks declared grants;
- enforces unique stable labels;
- tracks whole-value provenance;
- rejects tainted action input;
- rejects tainted or unstable provider identity;
- checks recovery against catalog evidence;
- requires reconciliation grants;
- blocks any action or observation whose recovery mode is unknown.

It returns separate `ok` and `executable` statuses. An unknown-recovery workflow
may be structurally admissible (`ok: true`) but forbidden to execute.

## Compiler

The compiler runs source verification, then lowers accepted syntax into a small
IR. It assigns structural sites and retains the expression and validation graph
needed for runtime re-verification.

The compiler does not:

- grant provider authority;
- certify provider claims;
- make blocked workflows executable;
- seal IR against modification.

## Runtime IR verifier

The runtime verifier treats IR as untrusted input. It checks:

- IR and step shape;
- version;
- workflow and label identity;
- compiler-assigned structural sites;
- provider operation kind;
- identity presence and provenance;
- recovery presence and catalog match;
- validation evidence path;
- declared grants;
- host-supplied runtime grants.

It reconstructs a semantic program from IR rather than trusting serialized
analysis results.

Compiler and runtime currently share semantic verification code. This avoids
drift in the implementation, while production assurance should add differential
tests, an independently specified IR schema, and adversarial IR fuzzing.

## Diagnostics as an AI interface

Diagnostics are repair directives, not prose logs. Each one has:

- stable code;
- severity;
- precise message;
- source location where available;
- concrete repair;
- structured evidence details where useful.

The generate-check-repair harness returns the full prior diagnostic set to the
model. A provider recovery mismatch says what the catalog requires; an unknown
contract says that execution is blocked rather than suggesting a guess.

## Threat model

The verifier treats source and IR as untrusted. It checks catalog structure
and recovery evidence at load time and when callers supply an in-memory
catalog. The host remains responsible for the truth of those claims, grant
issuance, provider implementations and journal integrity.

See [ADR-0005](../adr/0005-runtime-reverifies-ir.md).
