# Human-in-the-Loop Checkpoints in LangGraph

LangGraph human-in-the-loop that survives restarts: create the approval card in its own node, pause on interrupt(), resume from any process once Impri decides.

---

## Why the obvious version opens a second card

`interrupt()` pauses a graph inside a node and the checkpointer stores the run. The calling process can exit; any process with the same checkpointer and `thread_id` continues it with `new Command({ resume })`. That suits an approval that takes a day.

The catch is in LangGraph's own rules: on resume, "the node restarts from the beginning of the node where the interrupt was called when resumed, so any code before the interrupt runs again" ([Interrupts](https://docs.langchain.com/oss/javascript/langgraph/interrupts)). A node that calls `POST /v1/actions` and then `interrupt()` posts twice. An earlier revision of this page did exactly that, so we ran it against a local Impri: after the reviewer approved, the replayed POST got `201` and a second pending card. Impri's own dedup only folds a card into an identical one that is still `pending`, and by the time the graph resumes it isn't.

LangGraph's docs now describe the fix for approvals that live in another system: submit in one node, checkpoint the id, interrupt in a separate node, and treat the resume value "as acknowledgement that the operator returned, not as the approval decision itself."

---

## Three nodes: propose, wait, act

A support agent that can refund a ticket, built that way (LangGraph.js 1.8.0, `@langchain/langgraph-checkpoint-sqlite` 1.1.1):

```typescript
import { Annotation, END, START, StateGraph, interrupt, type LangGraphRunnableConfig } from "@langchain/langgraph";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import { payments } from "./payments"; // your payment provider's client

export const IMPRI = process.env.IMPRI_BASE_URL ?? "https://api.impri.dev";
export const headers = { Authorization: `Bearer ${process.env.IMPRI_API_KEY}`, "Content-Type": "application/json" };

const State = Annotation.Root({
  ticketId: Annotation<string>(),
  customer: Annotation<string>(),
  refundCents: Annotation<number>(),
  actionId: Annotation<string>(),
  decision: Annotation<string | undefined>(),
});

// 1. Create the card. The action id is checkpointed when this node returns.
async function proposeRefund(state: typeof State.State, config: LangGraphRunnableConfig) {
  const amount = (state.refundCents / 100).toFixed(2);
  const res = await fetch(`${IMPRI}/v1/actions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      kind: "refund.issue",
      title: `Refund $${amount} to ${state.customer}`,
      preview: { format: "markdown", body: `Ticket **${state.ticketId}**: refund **$${amount}** to ${state.customer}.` },
      payload: { ticket_id: state.ticketId, customer: state.customer, amount_cents: state.refundCents },
      idempotency_key: `${config.configurable?.thread_id}:refund`, // a crash before the checkpoint gets this card back
      expires_in: 86400,
    }),
  });
  if (!res.ok) throw new Error(`Impri answered ${res.status}`);
  const action = await res.json();
  return { actionId: action.id };
}

// 2. Wait. Runs again from the top on every resume, so it only reads.
async function awaitDecision(state: typeof State.State) {
  const res = await fetch(`${IMPRI}/v1/actions/${state.actionId}`, { headers });
  if (!res.ok) throw new Error(`Impri answered ${res.status}`);
  const action = await res.json();
  if (action.status === "pending") {
    interrupt({ actionId: state.actionId }); // pauses; the resume value is only a wake-up call
    return {}; // woken while still pending: loop back and pause again
  }
  return { decision: action.status }; // approved, rejected or expired
}

// 3. Act, and only on an approval read from Impri.
async function issueRefund(state: typeof State.State) {
  if (state.decision !== "approved") return {};
  await payments.refund({ customer: state.customer, amountCents: state.refundCents, idempotencyKey: state.actionId });
  const res = await fetch(`${IMPRI}/v1/actions/${state.actionId}/result`, {
    method: "POST",
    headers,
    body: JSON.stringify({ status: "executed" }),
  });
  // 409 means another run already reported this card; anything else needs a look
  if (!res.ok) console.warn(`Impri /result answered ${res.status} for ${state.actionId}`);
  return {};
}

export const graph = new StateGraph(State)
  .addNode("proposeRefund", proposeRefund)
  .addNode("awaitDecision", awaitDecision)
  .addNode("issueRefund", issueRefund)
  .addEdge(START, "proposeRefund")
  .addEdge("proposeRefund", "awaitDecision")
  .addConditionalEdges("awaitDecision", (s) => (s.decision ? "issueRefund" : "awaitDecision"))
  .addEdge("issueRefund", END)
  .compile({ checkpointer: SqliteSaver.fromConnString("checkpoints.db") });
```

What each part buys you:

- **`proposeRefund` runs once.** When it returns, the action id is in the checkpoint and no resume comes back here. The `idempotency_key` covers the gap left: a crash after Impri created the card but before the checkpoint. We killed the process right after the POST and continued with `graph.invoke(null, config)`: the repeated POST got `200` and the same card.
- **`awaitDecision` only reads.** It runs again on every resume, so it holds nothing but a `GET`. Woken while the card is pending, it falls through `interrupt()` and the conditional edge sends it back to pause again; we tried it: no new card, paused at `awaitDecision`.
- **The decision comes from Impri, not from the resume value.** Passing `true` to `resume` approves nothing. `issueRefund` pays only on `approved`; `rejected` and `expired` end the run.

---

## Waking the graph from another process

Your ticket handler starts the run. `invoke` returns when the graph pauses, with the card id in `__interrupt__`, and the process can exit:

```typescript
const config = { configurable: { thread_id: `ticket-${ticket.id}` } };
const out = await graph.invoke({ ticketId: ticket.id, customer: ticket.customerId, refundCents: 4000 }, config);
// out.__interrupt__ → [{ id: "…", value: { actionId: "act_…" } }]
```

The resume side needs no table mapping threads to cards: the paused checkpoint holds the `actionId` you passed to `interrupt()`.

```typescript
import { Command } from "@langchain/langgraph";
import { graph, headers, IMPRI } from "./graph";

// Call it from a cron for each open ticket, or from your Impri webhook handler.
export async function wake(threadId: string) {
  const config = { configurable: { thread_id: threadId } };
  const snapshot = await graph.getState(config);
  const waiting = snapshot.tasks.flatMap((t) => t.interrupts)[0];
  if (!waiting) return "not paused"; // finished, or never started

  const { actionId } = waiting.value as { actionId: string };
  const res = await fetch(`${IMPRI}/v1/actions/${actionId}`, { headers });
  if ((await res.json()).status === "pending") return "still pending"; // nothing to do yet

  await graph.invoke(new Command({ resume: "decided" }), config);
  return "resumed";
}
```

In our run the start, an early wake and the wake after the decision were three processes sharing one `checkpoints.db`. The refund was paid once and the card ended `executed` (via `POST /v1/actions/:id/result`). A later wake returned `not paused`, and a blind `Command` resume on the finished thread ran no node.

Call `wake()` from a cron over open tickets or from a [webhook](webhooks.md) handler; deliveries go out on Impri's 60-second tick, up to a minute after the decision. A run that crashed inside `issueRefund` has no interrupt to resume: `graph.invoke(null, config)` continues it from its last checkpoint.

---

## Two wakes at once can still pay twice

A webhook delivery and the cron can land in the same second. Both see a paused thread, both resume, and `issueRefund` runs in each. We started two wakes together six times; five runs called the payment provider twice. Impri accepted the first `executed` result and answered `409` to the second, after both refund calls had gone out.

So `issueRefund` passes the Impri action id as the provider's idempotency key. Stripe, for one, returns the saved first response for retries with the same `Idempotency-Key` and keeps keys at least 24 hours ([Stripe idempotent requests](https://docs.stripe.com/api/idempotent_requests)). Without such a key, run one waker per thread behind a lock keyed by `thread_id`.

---

## Pick a checkpointer that outlives the process

| Checkpointer | Package | Fits |
|---|---|---|
| `MemorySaver` | `@langchain/langgraph` | Tests only. The pause lives in one process and a restart loses it |
| `SqliteSaver.fromConnString("checkpoints.db")` | `@langchain/langgraph-checkpoint-sqlite` | One host; what we ran |
| `PostgresSaver.fromConnString(url)` | `@langchain/langgraph-checkpoint-postgres` | Several workers; call `await checkpointer.setup()` once before first use |

The default `durability: "async"` was enough: the paused checkpoint was there for the next process once `invoke()` returned. LangGraph's Python docs give the same re-run rule and the same advice for approvals outside the graph; we ran the TypeScript version.

---

## What Impri is and isn't doing here

Impri stores the proposed refund, notifies a reviewer and holds the decision. It doesn't know LangGraph, never calls `resume` for you and never touches the payment provider: the refund happens in your process, after your code reads the approval. The gate is only real if `issueRefund` is the sole path to `payments.refund`. If another node or another agent can call it directly, this checkpoint is decorative.

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key, and run the graph with a stand-in `payments.refund`: the card appears in your inbox, and approving it lets the next `wake()` finish the run. To keep everything on your machine, follow [Self-hosting](self-hosting.md) and set `IMPRI_BASE_URL=http://localhost:8484`. For a typed client, see the [TypeScript SDK](sdk-typescript.md); with `createDeepAgent`, [Deep Agents with `interruptOn`](human-in-the-loop-langchain-deep-agents.md) pauses before the tool runs; in Python with `create_agent`, [LangChain's HumanInTheLoopMiddleware with an approval inbox](human-in-the-loop-for-langchain-agents.md) does the pause for you, one card per tool call.
