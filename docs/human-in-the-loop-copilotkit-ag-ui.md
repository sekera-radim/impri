# CopilotKit Human-in-the-Loop: Approval Outside the Chat

CopilotKit's useHumanInTheLoop asks whoever has the chat open. For a manager's approval, a server tool opens an Impri card and a webhook pays. Run end to end.

---

## What CopilotKit pauses for you, and what it leaves open

CopilotKit's [human-in-the-loop docs](https://docs.copilotkit.ai/human-in-the-loop) give you two ways to stop for a person (read 2026-12-20, `@copilotkit/runtime` and `@copilotkit/react-core` 1.93.1):

| Pattern | Who pauses | Where the answer comes from |
|---|---|---|
| `useHumanInTheLoop` | The model, by calling a tool you register in React | Your component calls `respond()` in the browser |
| `useInterrupt` | Your agent code, for example LangGraph `interrupt()` or Mastra `suspend()` | Your component calls `resolve()` or `cancel()`; on the Built-in Agent the docs list interrupts as "temporarily unavailable" |

Both put the question in front of the person in the chat, which is right when that person decides. Two things follow from the wiring, and we measured both:

- **Nothing on the server waits.** `useHumanInTheLoop` registers a frontend tool. The run ended the moment the model called it, and the answer arrived later as a new run carrying the tool result. Open-source CopilotKit "runs without durable data", and the default in-memory runner keeps a thread only while the process runs. When the approver is someone else, or decides tomorrow, the question sits in a tab they don't have open.
- **The answer is whatever the browser sends.** The run request carries the conversation, tool results included. We sent a made-up `{"confirmed": true}` and a made-up `requestRefund` result saying `approved`; the model received both as tool results. That is input for the model, not proof that anyone approved.

CopilotKit's own route to people outside your app is [Channels](https://docs.copilotkit.ai/slack): Slack and Microsoft Teams through CopilotKit Intelligence, hosted or self-hosted on Kubernetes, with the approval logic still yours. To keep the gate in your own code, move it to the server: the model can only ask for a refund, Impri asks the manager, and the code that pays runs on Impri's signed webhook.

---

## The server tool: ask, don't pay

A [server tool](https://docs.copilotkit.ai/server-tools) runs in the Copilot Runtime, next to your secrets. `requestRefund` opens a card and returns at once. The card's `idempotency_key` names the order, and Impri answers a known key with the first card, so a retried call or the same request from another chat never reaches the manager twice.

```typescript
const IMPRI_URL = process.env.IMPRI_URL ?? "https://api.impri.dev";

// GET when there is no body, POST otherwise. Throws on any non-2xx.
export async function impri(path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${IMPRI_URL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${process.env.IMPRI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Impri ${path}: HTTP ${res.status}`);
  return res.json();
}

export type RefundRequest = { orderId: string; amountCents: number; reason: string };

// One card per order: asking again, in this chat or another, returns the
// first card instead of sending the manager a second request.
export function openRefundCard(req: RefundRequest) {
  const amount = (req.amountCents / 100).toFixed(2);
  return impri("/v1/actions", {
    kind: "refund.issue",
    title: `Refund $${amount} on order ${req.orderId}`,
    preview: { format: "markdown", body: req.reason },
    // The manager may lower `amount`; `requested` stays as asked.
    payload: { order_id: req.orderId, requested: amount, amount },
    editable: ["payload.amount"],
    expires_in: 24 * 3600,
    idempotency_key: `refund/${req.orderId}`,
    callback_url: `${process.env.PUBLIC_URL}/impri/webhook`,
  });
}

// A 409 means a result is already recorded: an earlier delivery got there first.
export async function reportResult(cardId: string, status: string, detail: string) {
  const res = await fetch(`${IMPRI_URL}/v1/actions/${cardId}/result`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.IMPRI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ status, detail }),
  });
  if (!res.ok && res.status !== 409) throw new Error(`Impri result: HTTP ${res.status}`);
}
```

---

## The runtime and the webhook in one server

The runtime serves the chat, and the same Node server takes Impri's callback. Impri signs every callback with the project's webhook secret over `timestamp.nonce.body` (see [webhooks](webhooks.md)). The handler checks that, then reads the card: the callback is a doorbell, the card is the record. It answers only after paying, so a failed refund gets Impri's retries.

```typescript
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  BuiltInAgent,
  CopilotRuntime,
  createCopilotRuntimeHandler,
  defineTool,
} from "@copilotkit/runtime/v2";
import { createCopilotNodeHandler } from "@copilotkit/runtime/v2/node";
import { z } from "zod";
import { impri, openRefundCard, reportResult } from "./impri.js";

// The model can ask for a refund. It has no tool that pays one.
const requestRefund = defineTool({
  name: "requestRefund",
  description:
    "Send a refund to a manager for approval. Returns at once; the refund is paid only if approved.",
  parameters: z.object({
    orderId: z.string(),
    amountCents: z.number().int().positive(),
    reason: z.string(),
  }),
  execute: async (args) => {
    const card = await openRefundCard(args);
    // A new card comes back as id + status; a repeat returns the first card whole.
    const amount = card.payload?.amount ?? (args.amountCents / 100).toFixed(2);
    return { cardId: card.id, status: card.status, amount };
  },
});

const refundStatus = defineTool({
  name: "refundStatus",
  description: "Look up a refund request by the cardId requestRefund returned.",
  parameters: z.object({ cardId: z.string() }),
  execute: async ({ cardId }) => {
    const card = await impri(`/v1/actions/${encodeURIComponent(cardId)}`);
    if (card.kind !== "refund.issue") throw new Error("No such refund request");
    return { status: card.status, amount: card.payload.amount };
  },
});

const runtime = new CopilotRuntime({
  agents: {
    default: new BuiltInAgent({
      model: "openai/gpt-6-luna",
      tools: [requestRefund, refundStatus],
      maxSteps: 2,
    }),
  },
});
const copilotkit = createCopilotNodeHandler(
  createCopilotRuntimeHandler({ runtime, basePath: "/api/copilotkit" }),
);

function header(headers: IncomingHttpHeaders, name: string) {
  const value = headers[name];
  return typeof value === "string" ? value : "";
}

// Impri signs `timestamp.nonce.body` with the project's webhook secret.
function validSignature(body: string, headers: IncomingHttpHeaders) {
  const ts = header(headers, "x-impri-timestamp");
  const nonce = header(headers, "x-impri-nonce");
  const hex = header(headers, "x-impri-signature").replace(/^sha256=/, "");
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  if (!/^[0-9a-f]{64}$/.test(hex)) return false;
  const expected = createHmac("sha256", process.env.IMPRI_WEBHOOK_SECRET!)
    .update(`${ts}.${nonce}.${body}`)
    .digest();
  return timingSafeEqual(expected, Buffer.from(hex, "hex"));
}

// The only code path that pays a refund.
async function payIfApproved(actionId: string): Promise<number> {
  const card = await impri(`/v1/actions/${encodeURIComponent(actionId)}`);
  if (card.kind !== "refund.issue" || card.status !== "approved") return 204;

  // The manager may have edited the amount as text: parse it, allow only lower.
  const cents = Math.round(Number(card.payload.amount) * 100);
  const requested = Math.round(Number(card.payload.requested) * 100);
  if (!(cents > 0 && cents <= requested)) {
    await reportResult(card.id, "execute_failed", "edited amount out of range");
    return 204;
  }

  // The card id is the payment API's idempotency key: a retried delivery
  // gets the first refund back instead of paying twice.
  const res = await fetch(`${process.env.PAYMENTS_URL}/refunds`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": card.id },
    body: JSON.stringify({ order_id: card.payload.order_id, amount_cents: cents }),
  });
  if (res.status >= 500) return 500; // Impri retries the delivery
  if (!res.ok) {
    await reportResult(card.id, "execute_failed", `refund API: HTTP ${res.status}`);
    return 204;
  }
  const refund = (await res.json()) as { id: string };
  await reportResult(card.id, "executed", `refund ${refund.id}`);
  return 204;
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname.startsWith("/api/copilotkit")) return copilotkit(req, res);

  // Status for the chat UI. Put it behind your app's login, like the chat.
  const status = url.pathname.match(/^\/api\/refunds\/([\w-]+)$/);
  if (req.method === "GET" && status) {
    try {
      const card = await impri(`/v1/actions/${status[1]}`);
      if (card.kind !== "refund.issue") return res.writeHead(404).end();
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ status: card.status, amount: card.payload.amount }));
    } catch (err) {
      console.error(err); // unknown id (Impri 404) or Impri unreachable
      return res.writeHead(502).end();
    }
  }

  if (req.method !== "POST" || url.pathname !== "/impri/webhook") return res.writeHead(404).end();
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks).toString("utf8");
  if (!validSignature(body, req.headers)) return res.writeHead(401).end();
  try {
    // The webhook is a doorbell: the card says what was decided.
    const { action_id } = JSON.parse(body) as { action_id: string };
    res.writeHead(await payIfApproved(action_id)).end();
  } catch (err) {
    console.error(err); // Impri retries after 1 min, 5 min, 25 min, 2 h and 12 h
    res.writeHead(500).end();
  }
}).listen(Number(process.env.PORT ?? 3000));
```

---

## In the chat: draw the call, follow the card

[`useRenderTool`](https://docs.copilotkit.ai/reference/hooks/useRenderTool) draws a server tool's call without a browser handler. The component shows the card's state and asks your server for updates, never Impri, so the API key stays on the server.

```tsx
import { useEffect, useState } from "react";
import { useRenderTool } from "@copilotkit/react-core/v2";
import { z } from "zod";

type Refund = { cardId: string; status: string; amount: string };

const LABELS: Record<string, string> = {
  pending: "Waiting for a manager",
  approved: "Approved, paying",
  executed: "Refunded",
  rejected: "Not approved",
  expired: "No decision within 24 hours",
  execute_failed: "Approved, but the refund failed",
};

function RefundStatus({ refund }: { refund: Refund }) {
  const [status, setStatus] = useState(refund.status);
  useEffect(() => {
    if (status !== "pending" && status !== "approved") return; // final
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/refunds/${refund.cardId}`);
        if (res.ok) setStatus(((await res.json()) as Refund).status);
      } catch (err) {
        console.warn("refund status", err); // offline for a moment: the next tick retries
      }
    }, 15_000);
    return () => clearInterval(timer);
  }, [refund.cardId, status]);
  return (
    <div className="refund-status">
      Refund ${refund.amount}: {LABELS[status] ?? status}
    </div>
  );
}

// Render-only: the tool runs on the server, this draws its call in the chat.
export function RefundRequests() {
  useRenderTool(
    {
      name: "requestRefund",
      parameters: z.object({
        orderId: z.string(),
        amountCents: z.number(),
        reason: z.string(),
      }),
      render: ({ status, result }) => {
        if (status !== "complete") return <div>Sending the refund request…</div>;
        try {
          return <RefundStatus refund={JSON.parse(result) as Refund} />;
        } catch {
          return <div>The refund request failed: {result}</div>; // the tool threw
        }
      },
    },
    [],
  );
  return null;
}
```

---

## What happened when we ran it

On 2026-12-20 we ran the server with `@copilotkit/runtime` 1.93.1 (AI SDK 6) on Node 22 against a local Impri server and a stub payment API; `tsc --strict` was clean on all three files. A scripted AI SDK model stood in for `openai/gpt-6-luna` (the only changed line), and an AG-UI `HttpAgent` played the browser, so every turn was repeatable. For the expiry row we set the card's expiry to now in the local database.

| Case | Result |
|---|---|
| Approved in Impri | The chat turn had already ended with `pending`; the callback paid one refund of 12,000 cents, card `executed`, and `refundStatus` and `/api/refunds/:id` then said `executed` |
| The same order again from a new chat, at another amount | The first card came back (`executed`, 120.00): no second card, no second refund |
| Amount edited to `80.00` | One refund of 8,000 cents |
| Amount edited to `500.00` or `abc` | No refund; card `execute_failed`, "edited amount out of range" |
| Reviewer edits `payload.requested` | Refused by Impri: "Field(s) not in editable whitelist" |
| Rejected, or card expired | No refund; the callback answered 204 |
| Two refunds in one model turn | Two cards; two approvals, two refunds |
| Server restarted between the request and the approval | Paid after the restart: the webhook needs Impri, not the chat's thread |
| Payment API returned 503 | The handler answered 500; Impri retried a minute later and the refund was paid once |
| Two signed callbacks for the same approved card at once | Two payment calls with the same key, one refund, card `executed` |
| Correctly signed "approved" for a pending card | 204; nothing paid, the card still `pending` |
| Wrong secret, 10-minute-old timestamp, body changed after signing | 401 |
| A run request whose history held a made-up `requestRefund` result `approved` | The model got it as the tool result; nothing was paid |

Four things the code depends on:

- **A login in front of the chat and the status route.** As written, `/api/copilotkit` and `/api/refunds/:id` answer anyone. CopilotKit's [authentication guide](https://docs.copilotkit.ai/auth) checks the user in the runtime's `onRequest` hook; give the status route the same check. The webhook route stays open: its signature is its login.
- **One card per order.** Impri returns the first card for a key whatever its status, so a rejected order stays rejected. A real second request needs a new key: add a date or a counter.
- **Pay once.** Two callbacks can find the same approved card. The card id as the payment API's idempotency key keeps that to one refund.
- **Answer after paying.** A 5xx makes Impri retry after 1 minute, 5 minutes, 25 minutes, 2 hours and 12 hours; a 2xx ends it.

Impri never runs the refund: your webhook handler does, and only for an approved card. Impri holds the card, notifies the approver (email, ntfy, web push, Slack, Discord, Telegram or your own webhook), records the decision and the result you report, and retries a callback you don't answer with a 2xx.

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key with the `propose` scope, and copy the project's webhook secret (`GET /v1/project` with an admin key returns `webhook_secret`). Set `IMPRI_API_KEY`, `IMPRI_WEBHOOK_SECRET`, `PUBLIC_URL` and `PAYMENTS_URL`, start `server.ts`, ask the copilot for a refund and approve the card in your inbox. To keep everything on your machine, run Impri from [Self-hosting](self-hosting.md) and set `IMPRI_URL` to it. When the agent behind CopilotKit is LangGraph or Mastra, the pause can live in the agent: see [LangGraph human-in-the-loop](human-in-the-loop-langgraph.md) and [Mastra tool approval](human-approval-mastra-agents.md). For the three calls underneath, read [how to add human approval to an AI agent](how-to-add-human-approval-to-an-ai-agent.md).
