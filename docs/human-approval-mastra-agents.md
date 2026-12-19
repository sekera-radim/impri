# Mastra Human-in-the-Loop: Tool Approval in an Inbox

Mark a Mastra tool requireApproval, open an Impri card when generate() suspends, and approve or decline the call from a signed webhook. Run end to end.

---

## What Mastra pauses for you, and what it leaves open

Mastra's [agent human-in-the-loop](https://mastra.ai/docs/agents/human-in-the-loop) and [workflow suspend and resume](https://mastra.ai/docs/workflows/suspend-and-resume) docs describe three ways to stop for a person (read 2026-12-19, `@mastra/core` 1.91.0):

| Pause | Where you set it | How it continues |
|---|---|---|
| Tool approval | `requireApproval: true` on `createTool()`, or `requireToolApproval` on `stream()` / `generate()` | `approveToolCall()` / `declineToolCall()`, or `approveToolCallGenerate()` / `declineToolCallGenerate()` after `generate()` |
| Tool suspension | `suspend()` inside a tool's `execute` | `resumeStream()` / `resumeGenerate()` with data matching the tool's `resumeSchema` |
| Workflow step | `suspend()` inside a `createStep()` | `run.resume()` with the step's resume data |

With a storage provider, the paused run is a snapshot, and `listSuspendedRuns()` finds it again after a restart. A declined call can carry a `reason`, which the model gets in place of the tool result. What the docs leave to you is the person: their examples approve in the same loop that saw the `tool-call-approval` chunk, and they warn that `requireApproval` "isn't an access control". Studio, `POST /tools/:toolId/execute` and the built-in MCP server run a tool without asking, and the [Client SDK](https://mastra.ai/reference/client-js/agents) can approve a paused call over HTTP.

When the person chatting approves their own action, that loop is enough. A refund is usually someone else's call, made later and elsewhere. Impri holds that decision: the agent opens a card, Impri notifies the approver (email, ntfy, web push, Slack, Discord, Telegram or your own webhook), and its signed webhook approves or declines the paused call in another process.

---

## The tool: approved in Impri or not paid

The card's `idempotency_key` names the run and the tool call. Impri answers a second `POST /v1/actions` with the same key by returning the first card, so the tool opens the card again to read it. It pays only when Impri says approved, whoever called `approveToolCall()`.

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

export type RefundArgs = { orderId: string; amountCents: number; reason: string };

// One card per paused tool call. The key names the run and the call, so
// opening it again returns the same card instead of a second one.
export function openCard(runId: string, toolCallId: string, args: RefundArgs) {
  return impri("/v1/actions", {
    kind: "refund.issue",
    title: `Refund $${(args.amountCents / 100).toFixed(2)} on order ${args.orderId}`,
    preview: { format: "markdown", body: args.reason },
    payload: { order_id: args.orderId, amount: (args.amountCents / 100).toFixed(2) },
    editable: ["payload.amount"],
    expires_in: 24 * 3600,
    idempotency_key: `mastra/${runId}/${toolCallId}`,
    callback_url: `${process.env.PUBLIC_URL}/impri/webhook`,
  });
}

// A 409 means a result is already recorded: an earlier try got there first.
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

```typescript
import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { LibSQLStore } from "@mastra/libsql";
import { z } from "zod";
import { openCard, reportResult } from "./impri.js";

const issueRefund = createTool({
  id: "issue-refund",
  description: "Refund all or part of an order. A person approves every refund first.",
  inputSchema: z.object({
    orderId: z.string(),
    amountCents: z.number().int().positive(),
    reason: z.string(),
  }),
  outputSchema: z.object({
    status: z.string(),
    refundId: z.string().optional(),
    amountCents: z.number().optional(),
  }),
  requireApproval: true,
  execute: async (args, context) => {
    // Run directly (Studio, POST /tools/:id/execute, MCP), there is no
    // approved call to check, so there is nothing to pay.
    const runId = context.agent?.runId;
    const toolCallId = context.agent?.toolCallId;
    if (!runId || !toolCallId) return { status: "not paid: no approved agent call" };

    // Opening the card again returns the existing one. Impri is the record:
    // whoever called approveToolCall(), only an approved card pays.
    const card = await openCard(runId, toolCallId, args);
    // "executed": a resume that died after paying is being finished by another.
    if (card.status !== "approved" && card.status !== "executed") {
      return { status: `not paid: card ${card.status}` };
    }

    // The reviewer may have edited the amount as text: parse it, allow only lower.
    const cents = Math.round(Number(card.payload.amount) * 100);
    if (!(cents > 0 && cents <= args.amountCents)) {
      await reportResult(card.id, "execute_failed", "edited amount out of range");
      return { status: "not paid: edited amount out of range" };
    }

    // The card id is the payment API's idempotency key: running this call
    // again returns the first refund instead of paying twice.
    const res = await fetch(`${process.env.PAYMENTS_URL}/refunds`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": card.id },
      body: JSON.stringify({ order_id: args.orderId, amount_cents: cents }),
    });
    if (!res.ok) {
      await reportResult(card.id, "execute_failed", `refund API: HTTP ${res.status}`);
      return { status: `not paid: refund API HTTP ${res.status}` };
    }
    const refund = (await res.json()) as { id: string };
    await reportResult(card.id, "executed", `refund ${refund.id}`);
    return { status: "refunded", refundId: refund.id, amountCents: cents };
  },
});

const refundAgent = new Agent({
  id: "refund-agent",
  name: "Refund agent",
  instructions:
    "You handle refund requests. Call issue-refund with the order id, the amount in cents and the customer's reason.",
  model: "openai/gpt-6-luna",
  tools: { issueRefund },
});

// The suspended run is a snapshot in this store, so another process can resume it.
export const mastra = new Mastra({
  agents: { refundAgent },
  storage: new LibSQLStore({ id: "refunds", url: "file:./mastra.db" }),
});
```

---

## First turn: pause, open a card, exit

`generate()` returns with `finishReason: "suspended"` and the paused call in `suspendPayload`. The process opens the card and ends; nothing waits in memory.

```typescript
import { mastra } from "./agent.js";
import { openCard } from "./impri.js";

const agent = mastra.getAgent("refundAgent");
const out = await agent.generate(process.argv[2]);

if (out.finishReason === "suspended") {
  // The run is saved and this process can exit. The card is the approval request.
  const { toolCallId, args } = out.suspendPayload;
  const card = await openCard(out.runId!, toolCallId, args);
  console.log(`waiting for approval: card ${card.id}, run ${out.runId}`);
} else {
  console.log(out.text);
}
```

---

## The webhook: approve or decline the paused call

Impri signs every callback with the project's webhook secret over `timestamp.nonce.body` (see [webhooks](webhooks.md)). The handler checks that, then reads the card: the callback is a doorbell, the card is the record. It answers only after the resume, so a failed resume gets Impri's retries.

```typescript
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { MastraError } from "@mastra/core/error";
import { mastra } from "./agent.js";
import { impri, openCard } from "./impri.js";

const agent = mastra.getAgent("refundAgent");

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

// Approve or decline the paused call. If the model then asks for another
// refund in the same run, that call gets its own card.
async function resume(card: any, runId: string, toolCallId: string) {
  const out =
    card.status === "approved"
      ? await agent.approveToolCallGenerate({ runId, toolCallId })
      : await agent.declineToolCallGenerate({
          runId,
          toolCallId,
          reason: `The refund was not approved (Impri card ${card.status}).`,
        });
  if (out.finishReason === "suspended") {
    await openCard(out.runId!, out.suspendPayload.toolCallId, out.suspendPayload.args);
  } else {
    console.log(`run ${runId}: ${out.text}`); // reply to the customer here
  }
}

createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/impri/webhook") return res.writeHead(404).end();
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks).toString("utf8");
  if (!validSignature(body, req.headers)) return res.writeHead(401).end();

  try {
    // The webhook is a doorbell: the card says what was decided, and for which run.
    const { action_id } = JSON.parse(body) as { action_id: string };
    const card = await impri(`/v1/actions/${action_id}`);
    const [prefix, runId, toolCallId] = String(card.idempotency_key ?? "").split("/");
    if (prefix !== "mastra" || !["approved", "rejected", "expired"].includes(card.status)) {
      return res.writeHead(204).end(); // just created, already executed, or not ours
    }
    await resume(card, runId, toolCallId);
    res.writeHead(204).end();
  } catch (err) {
    // An earlier delivery already resumed this run: stop the retries.
    if (err instanceof MastraError && err.id === "AGENT_RESUME_NO_SNAPSHOT_FOUND") {
      return res.writeHead(410).end();
    }
    // Anything else, including a resume still running elsewhere: Impri retries
    // after 1 min, 5 min, 25 min, 2 h and 12 h.
    console.error(err);
    res.writeHead(500).end();
  }
}).listen(Number(process.env.PORT ?? 8787));
```

---

## What happened when we ran it

On 2026-12-19 we ran this code with `@mastra/core` 1.91.0, `@mastra/libsql` 1.35.1 and Node 22 against a local Impri server and a stub payment API, `tsc --strict` clean. A scripted model stood in for `openai/gpt-6-luna` (the only changed line), so every turn was repeatable. For the expiry row we set the card's expiry to now in the local database.

| Case | Result |
|---|---|
| Approved in Impri | The webhook process resumed the run; one refund of 12,000 cents, card `executed`, the model got `refunded` with the refund id |
| Amount edited to `80.00` | Refund of 8,000 cents, and the model's tool result said 8,000 |
| Amount edited to `500.00` or `abc` | No refund; card `execute_failed`, "edited amount out of range" |
| Rejected, or card expired | `declineToolCallGenerate()`; the model got "The refund was not approved (Impri card rejected)." instead of a result |
| Two refunds in one model turn | The run paused on the first; approving it paused the same run on the second, which got its own card. Two approvals, two refunds, one reply |
| Payment API returned 503 | Card `execute_failed`; the model was told the refund failed |
| `approveToolCallGenerate()` called directly while the card was pending | "not paid: card pending"; the run ended, so a later approval got a 410 and paid nothing |
| Tool run directly, outside an agent run | "not paid: no approved agent call" |
| The same run approved from two processes at once | The second threw `AGENT_RESUME_ALREADY_CLAIMED`; one refund, one model turn |
| A callback after the run had finished | `AGENT_RESUME_NO_SNAPSHOT_FOUND`, answered 410 |
| Correctly signed "approved" for a pending card | 204; nothing ran, the card still said `pending` |
| Wrong secret, 10-minute-old timestamp, body changed after signing | 401 |
| Payment took 20 seconds, then the worker was killed mid-payment | Impri's delivery timed out after 10 seconds; its retry reached the restarted worker about two minutes later, Mastra logged "Taking over resume claim … whose lease lapsed; the suspended tool call runs again", and the payment API returned the first refund for the same key: one refund, card `executed` |

Three things the code above depends on:

- **Both processes share the storage.** The snapshot is how the webhook process resumes a run it never started; here a LibSQL file, in production a database both reach.
- **Pay once.** Mastra runs a paused call again when the resume that took it stops renewing its claim (60 seconds in `@mastra/core` 1.91.0). The payment API's idempotency key, the card id, keeps that to one refund.
- **Answer after the resume.** A 5xx makes Impri retry after 1 minute, 5 minutes, 25 minutes, 2 hours and 12 hours, which is what finished the run whose worker died. A model turn longer than Impri's 10-second wait only costs one extra callback, which finds the card `executed` (204) or the run finished (410).

Impri never runs the refund: the tool does, and only for an approved card. Impri holds the card, notifies the approver, records the decision and the result you report, and retries a webhook you don't answer with a 2xx.

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key with the `actions` scope, and copy the project's webhook secret (`GET /v1/project` with an admin key returns `webhook_secret`). Set `IMPRI_API_KEY`, `IMPRI_WEBHOOK_SECRET`, `PUBLIC_URL` and `PAYMENTS_URL`, run `webhook.ts`, ask the agent for a refund and approve the card in your inbox. To keep everything on your machine, run Impri from [Self-hosting](self-hosting.md) and set `IMPRI_URL` to it. For the same pause in an app built on the AI SDK directly, see [Vercel AI SDK human-in-the-loop with toolApproval](human-approval-vercel-ai-sdk.md); for a durable workflow on Workers, [Cloudflare Agents human-in-the-loop with waitForApproval](human-in-the-loop-cloudflare-agents.md); for the three calls underneath, [how to add human approval to an AI agent](how-to-add-human-approval-to-an-ai-agent.md).
