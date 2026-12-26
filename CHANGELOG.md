# Changelog

All notable changes to Expresso are recorded here.

## Unreleased

### Changed

- Development, testing, packaging and the standalone authoring checker use
  Bun 1.5. The package has no runtime dependencies.
- The verifier checks closed record fields and rejects impossible ordering
  comparisons and non-boolean requirements. Syntax errors include repair
  guidance in both the CLI and the authoring plugin.
- Journal implementations can provide asynchronous `snapshot(executionId)`
  and `append(event)` methods. The in-memory journal indexes executions.
  Calling `snapshot()` returns all entries. External journals must provide
  immediate readback of each append with the original event payload intact.
- Completed replay skips provider setup. Reconciliation accepts only a
  validated reply before deciding whether another dispatch is safe.
- Workflow, catalog and experiment files and model command output must use
  valid UTF-8. The runtime bounds record nesting and repeated expansion of
  shared objects before serialization.
- Replay requires an `executionHash` on every plan, a dispatch before direct
  completion or failure, and a durable receipt for every completion. Finish
  in-flight runs on their original runtime before upgrading. Older journals
  without this evidence cannot safely resume on the new runtime.
- Unknown recovery on an observation blocks execution before the first
  provider call. The runtime requires plain JSON data for host inputs,
  provider replies and journal records.
- The experiment runner stops when provider recovery evidence is missing.
  It checks every catalog before generation and limits combined adapter
  output to 4 MiB. Round limits must be positive decimal integers.

### Removed

- Replace `MemoryJournal.find(type, structuralIdentity)` with
  `journal.snapshot(executionId).findLast(...)`. Match the event type and
  structural identity in the predicate.
- Replace the synthetic provider's refund-only `inspect().dispatches`
  with `inspect().providerDispatches.refunds`. The same object also tracks
  confirmations and ticket closures.

### Fixed

- Recovery validates the recorded order of provider sites and checks the
  original input, identity and recovery contract before replay. Ambiguous
  lookup results leave the action pending.
- A replay cannot add or drop future actions. Journal callbacks cannot
  change the request sent to a provider, and a reentrant host callback
  cannot start a second dispatch on the same journal and execution ID.
- Restoring grouped journal histories preserves the highest sequence number.
- Unicode line separators end comments. Negative zero is rejected before
  JSON persistence can change an identity.
- The runtime checks remaining provider handlers before dispatching a new
  action. Synthetic handlers reject incomplete requests.
- CLI output writes preserve inputs and replace completed files atomically.
  Output symlinks and directory paths are rejected. The command printed by
  `init` handles spaces, shell metacharacters and leading dashes.
- The compiler rejects malformed caller-supplied syntax trees before lowering
  them. The standalone authoring guide uses the bundled catalog's operations.

## 0.3.4 — 2026-09-17

### Added

- A three-action customer-resolution example and machine-readable demo trace
  covering refund reconciliation, customer confirmation, and support-ticket
  closure.
- Synthetic message and support provider contracts with conformance coverage
  for recovery across sequential external effects.

## 0.3.3 — 2026-09-17

### Changed

- Republished as a new version after the previous `0.3.0`–`0.3.2` releases were
  unpublished during the security clean-up. The registry permanently retires
  published version numbers, so a new version is required to republish; the
  package contents are otherwise unchanged from `0.3.2`.

## 0.3.2 — 2026-08-01

### Added

- Native Claude Code marketplace metadata for the self-contained expresso
  authoring plugin.
- Claude Code installation instructions and manifest regression coverage.

### Changed

- Updated repository, package, and plugin positioning to "Keep your agents in
  check."
- Added the language specification and test suite to the published npm package.
- Updated public links from the preview hostname to `https://expresso.build`.

## 0.3.1 — 2026-07-29

### Changed

- Relicensed the repository, npm package, and Codex plugin under Apache-2.0.
- Aligned the README, package metadata, plugin listing, release documentation,
  and website with the public product language: rules, permissions, identity,
  and recovery before an agent acts.
- Replaced release-candidate and unpublished messaging with live installation
  instructions and an explicit production integration boundary.

## 0.3.0 — 2026-07-29

### Added

- Public `@technodotventures/expresso` package metadata and an overwrite-safe `init`
  command.
- Clean-room npm packing, installation, initialization, and checking tests.
- Self-contained Codex authoring plugin with generated compiler assets and
  marketplace metadata.
- Node.js 22/24 CI across Linux, macOS, and Windows.
- Manually approved npm publication workflow.

### Changed

- Runtime execution now requires trusted-host grants before any provider
  dispatch.
- Observation and action plans are journalled and checked for drift before
  ambiguous-response recovery.
- Provider identities and structured inputs are compared by value during
  recovery.

### Security

- Non-repeatable observations fail closed after an ambiguous provider response.
- Runtime diagnostics identify missing grants and recovery-plan drift.
