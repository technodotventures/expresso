<p align="center">
  <a href="#try-it"><img src="https://raw.githubusercontent.com/technodotventures/.github/main/profile/cards/expresso.png" width="560" alt="Expresso: keep your agents in check"></a>
</p>

<h1 align="center">Expresso</h1>

<p align="center"><b>Keep your agents in check.</b><br>
Say what an agent is allowed to do in a few plain rules. Expresso checks them like code, before anything happens.</p>

<p align="center">
  <a href="#try-it">Try it</a> ·
  <a href="docs/spec/language.md">Language</a> ·
  <a href="docs/cli.md">Commands</a> ·
  <a href="VISION.md">Vision</a> ·
  <a href="https://www.npmjs.com/package/@technodotventures/expresso">npm</a>
</p>

You keep your model, framework and code. Expresso sits at the one point where a model's answer becomes a real action, such as a refund, and does three things:

- **`observe`** records what the model proposed.
- **`validate`** checks it against your rules.
- **`action`** runs it with a fixed identity, so a lost reply doesn't turn into a second refund.

## Example

This workflow lets an agent propose a refund. The amount can't be more than the customer paid, and the refund must go to that same customer.

```expresso
workflow RefundCustomer {
  input {
    case_id: string
    customer_id: string
    remaining_paid: integer
  }

  grants {
    ai.propose_refund
    payments.refund
    payments.lookup_refund
  }

  let proposal = observe "propose-refund" ai.propose_refund {
    case_id: input.case_id
  }

  let refund = validate proposal {
    require proposal.amount > 0
    require proposal.amount <= input.remaining_paid
    require proposal.customer_id == input.customer_id
    return {
      refund_id: input.case_id
      amount: proposal.amount
      customer_id: proposal.customer_id
    }
  }

  action "issue-refund" payments.refund {
    identity refund.refund_id
    recovery reconcile
    input {
      refund_id: refund.refund_id
      amount: refund.amount
      customer_id: refund.customer_id
    }
  }
}
```

The compiler rejects a workflow that sends a proposal straight to an action, gives an action an unstable identity or claims a recovery its provider doesn't support. The runtime checks again before it acts.

## Try it

You need [Bun](https://bun.sh) 1.5 or later.

```bash
bunx --bun @technodotventures/expresso init
bunx --bun @technodotventures/expresso check expresso/refund.expresso
```

To watch it recover from a lost reply without sending a second refund, run the demo from a checkout:

```bash
git clone https://github.com/technodotventures/expresso.git && cd expresso
bun ci --ignore-scripts
bun run demo
```

## Write workflows with your coding agent

The plugin teaches your agent to write Expresso and checks its work with the bundled compiler.

**Claude Code**

```text
/plugin marketplace add technodotventures/expresso
/plugin install expresso@expresso
/reload-plugins
```

**Codex**

```bash
codex plugin marketplace add technodotventures/expresso --ref v0.3.4
codex plugin add expresso@expresso
```

## What it does and doesn't promise

Expresso protects the path from an uncertain answer to a real action. It doesn't make the answer right, and it can't promise that an outside service runs something exactly once.

The bundled providers are test fixtures, not production integrations. Before you connect a real one, you need:

- a host you trust, with credentials kept away from the agent
- limits on which services workflow code can reach
- durable storage for the journal
- a provider adapter whose recovery you've tested

See the [runtime design](docs/architecture/runtime.md) and [semantic model](docs/spec/semantic-model.md).

## Contribute

Read the [contributing guide](CONTRIBUTING.md) and the [roadmap](ROADMAP.md). For help, see [support](SUPPORT.md). Report vulnerabilities [privately](SECURITY.md).

[Apache-2.0](LICENSE). Built by [Techno Ventures](https://techno.ventures).
