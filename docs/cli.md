# Commands

Run these with `bunx --bun @technodotventures/expresso`, or with `bun src/cli.mjs` from a checkout. The published package can differ from `main`.

```text
expresso init [directory]
expresso check <file> [--catalog <file>] [--json]
expresso compile <file> [--catalog <file>] [--out <file>] [--json]
expresso demo lost-response
expresso demo customer-resolution [--json]
expresso experiment <tasks.json> [--model-command <executable>] [--max-rounds <n>] [--out <file>]
expresso --version
```

`check` and `compile` prefer an explicit `--catalog`, then `providers.json` next
to the workflow, then `expresso/providers.json` in the current project. They
use the bundled catalog only when no local catalog exists.

`--json` emits a result with diagnostics for `check` and `compile`. A successful
compilation includes the IR in `ir`. Use `--out` to write the raw IR to a file,
or omit both options to print it. Exit codes are 0 for executable, 1 for
rejected or invalid commands, and 2 for admissible but blocked workflows.
`compile` and `experiment` replace output files atomically. Use a regular
output path separate from source files, catalogs and other inputs. The CLI
rejects symbolic links at the destination.

`demo customer-resolution` prints a prose trace by default. Add `--json` for
the machine-readable recovery trace.

`experiment` defaults to four attempts per task. Use a positive decimal
integer for `--max-rounds`. A trusted model command receives one JSON
request on standard input and must return a JSON object with a source string.

```json
{ "source": "workflow ..." }
```

The request includes the task, the prior diagnostics, and a minimized provider
catalog. Recovery facts are inputs to generation, never model inventions.

## Demos

`init` creates a checked example and a local provider catalog in `expresso/`. It
will not overwrite either file. Run `bun run demo` in the checkout to see one
provider dispatch, one external refund, and a journal containing
`ObservationPlanned`, `ObservationCommitted`, `ActionPlanned`,
`ActionDispatched`, `ActionOutcomeUnknown`, and `ActionCompleted`.

The repository also includes a three-action customer-resolution fixture. It
issues one synthetic refund, loses that provider reply, reconciles the existing
effect, then sends one confirmation and closes one support ticket:

```bash
bun src/cli.mjs check examples/customer-resolution.expresso
bun src/cli.mjs demo customer-resolution --json
```

The JSON trace separates the interrupted journal from external provider state,
then reports each recovered or newly completed action and its dispatch count.

## Repository map

```text
src/
  cli/            file handling, diagnostics and synthetic demos
  core/           structured diagnostics
  language/       tokenizer and whitelist parser
  verifier/       source and runtime IR verification
  compiler/       source-to-IR lowering
  runtime/        journal, evaluator, execution, synthetic providers
  providers/      provider-catalog validation
  harness/        generate-check-repair experiment loop
providers/        versioned provider contracts
examples/         checked workflows and synthetic inputs
experiments/      user-test tasks and repair fixtures
plugins/          self-contained Codex and Claude Code plugin
scripts/          package and plugin release checks
test/             semantic and runtime regression tests
.agents/          Codex plugin marketplace metadata
.claude-plugin/   Claude Code plugin marketplace metadata
docs/
  adr/            accepted architectural decisions
  architecture/   verifier, runtime, and trust-zone design
  spec/           language and semantic model
  experiments/    experiment protocol
  project/        release runbook and user-testing plan
```

Maintainers can check the plugin bundle from a checkout with `bun run check:plugin` and `bun run test:plugin`. Before publishing a new package, plugin or website version, follow the [release runbook](project/public-release.md).
