import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../language/grammar.mjs";
import { OutcomeUnknownError, RuntimeError } from "./errors.mjs";

/** @import { Handler, Providers } from "./execute.mjs" */
/** @import { Values } from "./expressions.mjs" */
/** @typedef {{input: Values, receipt: Values}} Effect */

/** @param {unknown} identity */
function identityKey(identity) {
  if (typeof identity === "string" && !identity.startsWith("@")) return identity;
  return "@" + JSON.stringify(identity, (_, value) => isRecord(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value);
}

export function createSyntheticProviders({
  failAfterRefundOnce = false,
  proposal = { amount: 250, customer_id: "customer-1", reason: "duplicate charge" },
} = {}) {
  /** @type {Record<"refunds" | "confirmations" | "tickets", Map<string, Effect>>} */
  const stores = { refunds: new Map(), confirmations: new Map(), tickets: new Map() };
  const providerDispatches = { refunds: 0, confirmations: 0, tickets: 0 };

  /** @param {keyof typeof stores} kind @param {string} key @param {unknown} input */
  function existing(kind, key, input) {
    const effect = stores[kind].get(key);
    if (effect && input !== undefined && !isDeepStrictEqual(effect.input, input)) {
      throw new RuntimeError("R302_IDENTITY_CONFLICT", "The provider identity already has a different input.");
    }
    return effect && structuredClone(effect.receipt);
  }

  /** @param {keyof typeof stores} kind @returns {Handler} */
  function lookup(kind) {
    return input => {
      const result = existing(kind, identityKey(input.provider_identity), input.original_input);
      return result ? { found: true, result } : { found: false };
    };
  }

  /**
   * @param {keyof typeof stores} kind
   * @param {(input: Values, id: unknown) => Values} makeReceipt
   * @returns {Handler}
   */
  function action(kind, makeReceipt) {
    return (input, { providerIdentity }) => {
      providerDispatches[kind]++;
      const key = identityKey(providerIdentity);
      const previous = existing(kind, key, input);
      if (previous) return previous;
      const receipt = makeReceipt(input, providerIdentity);
      stores[kind].set(key, structuredClone({ input, receipt }));
      if (kind === "refunds" && failAfterRefundOnce) {
        failAfterRefundOnce = false;
        throw new OutcomeUnknownError("Synthetic provider completed the refund, then lost the response.");
      }
      return receipt;
    };
  }

  /** @type {Providers} */
  const providers = {
    "ai.propose_refund": () => structuredClone(proposal),
    "payments.refund": action("refunds", (input, refund_id) => ({
      refund_id, status: "succeeded", amount: input.amount,
    })),
    "payments.lookup_refund": lookup("refunds"),
    "messages.send_confirmation": action("confirmations", (input, message_id) => ({
      message_id, status: "sent", customer_id: input.customer_id,
    })),
    "messages.lookup_confirmation": lookup("confirmations"),
    "support.close_ticket": action("tickets", (input, ticket_id) => ({
      ticket_id, status: "closed", case_id: input.case_id,
    })),
    "support.lookup_ticket": lookup("tickets"),
  };

  /** @param {Map<string, Effect>} store */
  function receipts(store) {
    return Object.fromEntries(store.entries().map(([key, effect]) => [key, effect.receipt]));
  }

  return {
    providers,
    inspect() {
      return structuredClone({
        dispatches: providerDispatches.refunds,
        providerDispatches,
        refunds: receipts(stores.refunds),
        confirmations: receipts(stores.confirmations),
        tickets: receipts(stores.tickets),
      });
    },
  };
}
