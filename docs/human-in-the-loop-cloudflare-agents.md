# Cloudflare Agents Human-in-the-Loop With waitForApproval

Pause a Cloudflare Agents SDK workflow with waitForApproval(), put the decision in an Impri inbox card, and resume it from a signed webhook. Run end to end.

---

## Where the Agents SDK can stop for a human

Cloudflare's [human-in-the-loop patterns](https://developers.cloudflare.com/agents/concepts/agentic-patterns/human-in-the-loop/) page and the [chat agents](https://developers.cloudflare.com/agents/communication-channels/chat/chat-agents/) docs describe four layers (read 2026-12-18, `agents` 0.37.1):

| Layer | API | Who answers | How long it waits |
|---|---|---|---|
| Chat tool | `needsApproval` on a tool of a chat agent; the page calls `addToolApprovalResponse({ id, approved })` | The person in the chat | Until they answer; the turn stays open |
| Workflow | `waitForApproval()` in an `AgentWorkflow`; the agent calls `approveWorkflow()` or `rejectWorkflow()` | Whoever your code lets call those methods | "Months or years"; the timeout defaults to 24 hours, up to 365 days |
| Code Mode | `requiresApproval: true` on a connector method; `approve()` / `reject()` | Your app | "Until configured expiry" |
| MCP elicitation | `configureElicitationHandlers()` | The MCP client's user | "Minutes" |

When the person chatting approves their own action, the chat layer is all you need. A refund, a deploy or a contract change is usually someone else's call, made later and somewhere else. The workflow layer can wait that long, but the SDK leaves the rest to you: its example keeps a `pendingApprovals` list in agent state for a UI you write, and its reminder and escalation handlers are `console.log` placeholders. The inbox, the notification, the edit and the audit trail are yours to build.

That is the part Impri fills. The workflow opens a card, Impri notifies the approver (email, ntfy, web push, Slack, Discord, Telegram or your own webhook), and its signed webhook calls `approveWorkflow()` or `rejectWorkflow()`.

---

## The agent and its two entry points

`requestRefund` is what the model's tool or your UI calls; it starts a workflow and returns at once. `applyImpriDecision` is not `@callable`, so a chat client connected to the agent cannot approve its own refund; only the webhook route below reaches it.

```typescript
import { Agent, callable, getAgentByName, routeAgentRequest } from "agents";
import { AgentWorkflow, WorkflowRejectedError } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";

type RefundRequest = { orderId: string; amountCents: number; reason: string };
type RefundParams = RefundRequest & { agent: string };

// GET when there is no body, POST otherwise. Throws on any non-2xx.
async function impri(env: Env, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${env.IMPRI_URL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${env.IMPRI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Impri ${path}: HTTP ${res.status}`);
  return res.json();
}

// Report the outcome. A 409 on a retried step means an earlier try already did.
async function reportResult(env: Env, cardId: string, status: string, detail: string) {
  const res = await fetch(`${env.IMPRI_URL}/v1/actions/${cardId}/result`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.IMPRI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ status, detail }),
  });
  if (!res.ok && res.status !== 409) throw new Error(`Impri result: HTTP ${res.status}`);
}

export class RefundAgent extends Agent<Env> {
  // The model's refund tool (or your UI) calls this. It returns at once:
  // the refund waits in a durable Workflow, not in this request.
  @callable()
  async requestRefund(refund: RefundRequest) {
    const workflowId = await this.runWorkflow("REFUND_WORKFLOW", {
      ...refund,
      agent: this.name,
    });
    return { workflowId, status: "waiting_for_approval" };
  }

  // Only the webhook route calls this. Not @callable: a chat client
  // connected to this agent cannot approve its own refund.
  async applyImpriDecision(workflowId: string, cardStatus: string) {
    if (!this.getWorkflow(workflowId)) return false;
    const { status } = await this.getWorkflowStatus("REFUND_WORKFLOW", workflowId);
    if (!["queued", "running", "waiting"].includes(status)) return false;
    if (cardStatus === "approved") {
      await this.approveWorkflow(workflowId, { reason: "Approved in Impri" });
    } else if (cardStatus === "rejected" || cardStatus === "expired") {
      await this.rejectWorkflow(workflowId, { reason: `Impri card ${cardStatus}` });
    }
    return true;
  }
}
```

---

## The workflow: card, wait, check, refund

The card is opened inside a step, so a retried step sends the same `idempotency_key` and Impri returns the first card instead of a second one. The key also names the agent and the workflow, which is how the webhook finds them. After the wait, the workflow reads the card again and refunds only an approved one, so an `approveWorkflow()` call from anywhere else can end the wait but cannot pay.

```typescript
export class RefundWorkflow extends AgentWorkflow<RefundAgent, RefundParams> {
  async run(event: AgentWorkflowEvent<RefundParams>, step: AgentWorkflowStep) {
    const { orderId, amountCents, reason, agent } = event.payload;
    const env = this.env;

    // 1. Open the card. A retried step sends the same idempotency_key,
    //    so Impri returns the first card instead of opening a second one.
    const card = await step.do("open impri card", async () => {
      const created = await impri(env, "/v1/actions", {
        kind: "refund.issue",
        title: `Refund $${(amountCents / 100).toFixed(2)} on order ${orderId}`,
        preview: { format: "markdown", body: reason },
        payload: { order_id: orderId, amount: (amountCents / 100).toFixed(2) },
        editable: ["payload.amount"],
        expires_in: 24 * 3600,
        idempotency_key: `refund/${encodeURIComponent(agent)}/${this.workflowId}`,
        callback_url: `${env.PUBLIC_URL}/impri/webhook`,
      });
      return { id: created.id as string };
    });

    // 2. Sleep until the webhook route approves or rejects. An expired card
    //    is a rejection; the timeout only matters if no webhook ever arrives.
    try {
      await this.waitForApproval(step, { timeout: "25 hours" });
    } catch (err) {
      if (err instanceof WorkflowRejectedError) throw err;
      const outcome = { status: "no_decision", cardId: card.id };
      await step.reportComplete(outcome);
      return outcome;
    }

    // 3. Impri is the record: run only an approved card. The reviewer may
    //    have edited the amount as text, so parse it and allow only lower.
    const decided = await step.do("read card", async () => {
      const a = await impri(env, `/v1/actions/${card.id}`);
      const cents = Math.round(Number(a.payload.amount) * 100);
      const ok = a.status === "approved" && cents > 0 && cents <= amountCents;
      return { ok, status: a.status as string, amountCents: cents };
    });
    if (!decided.ok) {
      if (decided.status === "approved") {
        await step.do("refuse edit", () =>
          reportResult(env, card.id, "execute_failed", "edited amount out of range"),
        );
      }
      const status = decided.status === "approved" ? "edit_refused" : decided.status;
      const outcome = { status, cardId: card.id };
      await step.reportComplete(outcome);
      return outcome;
    }

    // 4. The side effect. Workflows retries a failed step, so the payment
    //    API gets the card id as its idempotency key.
    let refund: { id: string };
    try {
      refund = await step.do("issue refund", async () => {
        const res = await fetch(`${env.PAYMENTS_URL}/refunds`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": card.id },
          body: JSON.stringify({ order_id: orderId, amount_cents: decided.amountCents }),
        });
        if (!res.ok) throw new Error(`refund API: HTTP ${res.status}`);
        return (await res.json()) as { id: string };
      });
    } catch (err) {
      await step.do("report failure", () =>
        reportResult(env, card.id, "execute_failed", String(err)),
      );
      throw err;
    }

    // 5. Close the card in Impri's record.
    await step.do("report result", () =>
      reportResult(env, card.id, "executed", `refund ${refund.id}`),
    );

    const outcome = { status: "refunded", cardId: card.id, refundId: refund.id };
    await step.reportComplete(outcome);
    return outcome;
  }
}
```

---

## The webhook route

Impri signs every callback with the project's webhook secret over `timestamp.nonce.body` (see [webhooks](webhooks.md)). The route checks that, ignores the callback Impri sends when the card is created, and treats the webhook only as a doorbell: it reads the card to learn its status and its workflow.

```typescript
async function validSignature(body: string, headers: Headers, secret: string) {
  const ts = headers.get("X-Impri-Timestamp") ?? "";
  const nonce = headers.get("X-Impri-Nonce") ?? "";
  const hex = (headers.get("X-Impri-Signature") ?? "").replace(/^sha256=/, "");
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  if (!/^[0-9a-f]{64}$/.test(hex)) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const mac = Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
  return crypto.subtle.verify("HMAC", key, mac, new TextEncoder().encode(`${ts}.${nonce}.${body}`));
}

async function impriWebhook(request: Request, env: Env) {
  const body = await request.text();
  if (!(await validSignature(body, request.headers, env.IMPRI_WEBHOOK_SECRET))) {
    return new Response("bad signature", { status: 401 });
  }
  const { action_id, status } = JSON.parse(body) as { action_id: string; status: string };
  // Impri also calls back once the card is created, with status "pending".
  if (status === "pending") return new Response(null, { status: 204 });

  // The webhook is a doorbell; the card says which workflow it belongs to.
  const card = await impri(env, `/v1/actions/${action_id}`);
  const [kind, agent, workflowId] = String(card.idempotency_key ?? "").split("/");
  if (kind !== "refund" || !agent || !workflowId) return new Response(null, { status: 204 });
  const stub = await getAgentByName(env.RefundAgent, decodeURIComponent(agent));
  const delivered = await stub.applyImpriDecision(workflowId, card.status);
  // 410 tells Impri to stop retrying a card whose workflow is gone.
  return new Response(null, { status: delivered ? 204 : 410 });
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/impri/webhook") {
      return impriWebhook(request, env);
    }
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
```

The bindings in `wrangler.jsonc`; `npx wrangler types` generates `Env` from them, and the two secrets go in with `npx wrangler secret put IMPRI_API_KEY` and `IMPRI_WEBHOOK_SECRET`:

```jsonc
{
  "name": "refund-agent",
  "main": "src/index.ts",
  "compatibility_date": "2026-12-01",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [{ "name": "RefundAgent", "class_name": "RefundAgent" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["RefundAgent"] }],
  "workflows": [
    { "name": "refund-workflow", "binding": "REFUND_WORKFLOW", "class_name": "RefundWorkflow" }
  ],
  "vars": {
    "IMPRI_URL": "https://api.impri.dev",
    "PUBLIC_URL": "https://refund-agent.<your-subdomain>.workers.dev",
    "PAYMENTS_URL": "https://payments.example.com"
  }
}
```

---

## What happened when we ran it

On 2026-12-18 we ran this code under `wrangler dev` (wrangler 4.176.0, `agents` 0.37.1) against a local Impri server and a stub payment API, with `tsc --strict` clean. The code ran as printed with local URLs in `vars`; for the expiry row we set the card's expiry to now in the local database, and for the timeout row we shortened the wait to 15 seconds.

| Case | Result |
|---|---|
| Card created | Impri called back within a minute with status `pending`; the route answered 204 |
| Approved in Impri | The next webhook resumed the workflow; one refund, card `executed` |
| Amount edited to `80.00` | Refund of 8,000 cents instead of 12,000 |
| Amount edited to `500.00` or `abc` | No refund; card `execute_failed`, "edited amount out of range" |
| Rejected, or card expired | `waitForApproval()` threw `WorkflowRejectedError`; workflow `errored`, no refund |
| Payment API returned 503 once | Step retried with the same `Idempotency-Key`; one refund |
| Payment API always 503 | 6 attempts, then `execute_failed` on the card |
| Impri recorded a result but the Worker got a 503 (a proxy in between) | The step retried, got 409, and went on; one refund, one result |
| Correctly signed "approved" for a pending card | Nothing ran: the route read the card, still `pending` |
| Wrong secret, 10-minute-old timestamp, body changed after signing | 401 |
| Webhook replayed after the workflow ended | 410 |
| Wait timed out before anyone decided | Workflow `complete` with `no_decision`; approving the card afterwards got a 410 and left it `approved` with nothing run |

Three things the code above depends on:

- **Keep the wait longer than the card.** With `expires_in` at 24 hours and the timeout at 25, Impri's expiry rejects the workflow first. The other way round, a late approval lands on a finished workflow and the inbox shows an approval that never ran.
- **Edit strings, not numbers.** The inbox edits a field as text, so the editable amount is the string `"120.00"` and the workflow parses and bounds it before paying.
- **Pay once.** Workflows retries a step whose side effect may already have happened; the payment API's idempotency key (the card id) is what keeps it to one refund.

Impri never runs the refund: the Worker does, in the "issue refund" step, which is the only place that calls the payment API. Impri holds the card, notifies the approver, records the decision and the result you report, and retries a webhook your Worker doesn't answer with a 2xx five times, waiting 1 minute, 5 minutes, 25 minutes, 2 hours and 12 hours between attempts.

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key with the `actions` scope, and copy the project's webhook secret (`GET /v1/project` with an admin key returns `webhook_secret`). Deploy the Worker, call `requestRefund` and approve the card in your inbox. To keep everything on your machine, run Impri from [Self-hosting](self-hosting.md) and set `IMPRI_URL` to it. For the same pause in a chat app built on the AI SDK, see [Vercel AI SDK human-in-the-loop with toolApproval](human-approval-vercel-ai-sdk.md); on Mastra, [a requireApproval tool approved from an Impri webhook](human-approval-mastra-agents.md); for the three calls this builds on, [how to add human approval to an AI agent](how-to-add-human-approval-to-an-ai-agent.md).
