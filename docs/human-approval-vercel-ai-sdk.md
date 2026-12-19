# Vercel AI SDK Human-in-the-Loop With toolApproval

AI SDK 7's toolApproval stops a risky tool call and returns an approval request. Impri shows it to a person; a later process resumes the run on their decision.

---

## What the AI SDK does, and what it leaves to you

Since AI SDK 7 (`ai` 7.0.0, June 2026), approval is a setting of the call: `toolApproval` on `generateText`, `streamText` or `ToolLoopAgent`. The [migration guide](https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0) is explicit: "The `needsApproval` property on `tool()` and `dynamicTool()` is deprecated in AI SDK 7 for `generateText`, `streamText`, and `ToolLoopAgent`." Each tool gets `'not-applicable'` (run it), `'approved'` or `'denied'` (decided automatically), `'user-approval'`, or a function that returns one at call time.

A manual approval blocks nothing. The [tool calling docs](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling): "generateText and streamText don't pause execution. Instead, they complete and return tool-approval-request parts in the result content." You add a `tool-approval-response` to the messages and call the model again. The docs' examples answer from the same process or from a chat UI (`useChat` with `addToolApprovalResponse`).

A support agent working a ticket queue has no chat window; the person who approves a $120 refund answers an hour later. You still need a place to show the request, a place for the history to wait, and a process to resume it. Below, Impri shows it and two functions do the rest. We ran every line with `ai` 7.1.7 (released 2026-12-15) against a local Impri server.

---

## The agent: refunds over $50 wait for a person

```typescript
import { generateText, isStepCount, tool, type ModelMessage } from "ai";
import { openai } from "@ai-sdk/openai";
import { z } from "zod";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { payments } from "./payments.js"; // your payment client

export const IMPRI = process.env.IMPRI_BASE_URL ?? "https://api.impri.dev";
export const headers = { Authorization: `Bearer ${process.env.IMPRI_API_KEY}`, "Content-Type": "application/json" };

const issueRefund = tool({
  description: "Refund part or all of a card charge.",
  inputSchema: z.object({ chargeId: z.string(), amountCents: z.number().int().positive(), reason: z.string() }),
  // Same tool call, same key: the payment provider refunds once even if a wake runs this twice.
  execute: ({ chargeId, amountCents }, { toolCallId }) =>
    payments.refund({ chargeId, amountCents, idempotencyKey: `refund:${toolCallId}` }),
});

export function step(messages: ModelMessage[]) {
  return generateText({
    model: openai("gpt-5.4-mini"),
    system: "You handle refund requests. If a refund is not approved, do not retry it; say a person will follow up.",
    tools: { issueRefund },
    toolApproval: {
      issueRefund: ({ amountCents }) =>
        amountCents > 5000 ? { type: "user-approval", reason: "Refunds over $50 need a person" } : undefined,
    },
    experimental_toolApprovalSecret: process.env.TOOL_APPROVAL_SECRET, // signs the stored request
    stopWhen: isStepCount(5), // small refunds run unasked, then the model writes the reply
    messages,
  });
}

export type Conversation = { messages: ModelMessage[]; cards: Record<string, string> }; // approvalId -> Impri action id

export async function load(id: string): Promise<Conversation> {
  return JSON.parse(await readFile(`conversations/${id}.json`, "utf8"));
}

export async function save(id: string, conv: Conversation) {
  await mkdir("conversations", { recursive: true });
  const tmp = `conversations/${id}.json.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(conv));
  await rename(tmp, `conversations/${id}.json`);
}

// Approval requests in the history that have no response yet, with the tool call they are for.
export function openRequests(messages: ModelMessage[]) {
  const calls = new Map<string, { toolName: string; input: unknown }>();
  const open = new Map<string, string>(); // approvalId -> toolCallId
  for (const m of messages) {
    if (typeof m.content === "string") continue;
    for (const part of m.content) {
      if (part.type === "tool-call") calls.set(part.toolCallId, part);
      if (part.type === "tool-approval-request") open.set(part.approvalId, part.toolCallId);
      if (part.type === "tool-approval-response") open.delete(part.approvalId);
    }
  }
  return [...open].map(([approvalId, toolCallId]) => ({ approvalId, toolCallId, ...calls.get(toolCallId)! }));
}

export async function openCards(id: string, conv: Conversation) {
  for (const { approvalId, input } of openRequests(conv.messages)) {
    if (conv.cards[approvalId]) continue;
    const { chargeId, amountCents, reason } = input as { chargeId: string; amountCents: number; reason: string };
    const res = await fetch(`${IMPRI}/v1/actions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "refund",
        title: `Refund $${(amountCents / 100).toFixed(2)} on ${chargeId}`,
        preview: { format: "markdown", body: `**Reason the agent gave:** ${reason}` },
        payload: { conversationId: id, chargeId, amountCents },
        idempotency_key: `${id}:${approvalId}`, // a rerun after a crash gets the same card back
        expires_in: 86400,
      }),
    });
    if (!res.ok) throw new Error(`Impri answered ${res.status}`);
    conv.cards[approvalId] = (await res.json()).id;
    await save(id, conv);
  }
}

export async function start(id: string, text: string) {
  const conv: Conversation = { messages: [{ role: "user", content: text }], cards: {} };
  const result = await step(conv.messages);
  conv.messages.push(...result.responseMessages);
  await save(id, conv); // history first: the approval ids the cards point at must survive a crash
  await openCards(id, conv);
  return result.stoppedBy === "approval" ? "waiting for approval" : result.text;
}
```

- **Small refunds run.** The policy returns `undefined` for $50 and under. `stopWhen: isStepCount(5)` lets the model reply after the tool; `generateText` stops after one step by default.
- **Larger ones stop.** Our first call made one model request, paid nothing and returned `stoppedBy: "approval"` with a `tool-approval-request` (`approvalId`, `toolCallId`, `reason`) in `responseMessages`.
- **History before the card.** When we dropped the stored card ids and ran `openCards()` again, as after a crash between the two steps, Impri answered `200` with the same card. `wake()` calls it first for that reason.
- **No editable fields.** The docs: "The approval reason is not a channel for passing data to an approved tool." A reviewer who wants a different amount rejects.

---

## Resuming from another process

Run `wake(id)` from a one-minute cron. To be woken instead, give the card a `callback_url` such as `https://agent.example.com/impri?conversation=<id>`: Impri posts `action.updated` when the card is decided or expires, on its 60-second delivery tick. Check the signature as in [Webhooks](webhooks.md), then call `wake()`.

```typescript
import { mkdir, writeFile } from "node:fs/promises";
import type { ToolApprovalResponse } from "ai";
import { IMPRI, headers, load, openCards, openRequests, save, step } from "./agent.js";

export async function wake(id: string) {
  const conv = await load(id);
  await openCards(id, conv); // a crash in start() between save() and the card POST is finished here
  const open = openRequests(conv.messages);
  if (open.length === 0) return "nothing to resume";

  const responses: ToolApprovalResponse[] = [];
  for (const { approvalId } of open) {
    const res = await fetch(`${IMPRI}/v1/actions/${conv.cards[approvalId]}`, { headers });
    if (!res.ok) throw new Error(`Impri answered ${res.status}`);
    const { status } = await res.json();
    if (status === "pending") return "still pending"; // resume only when every call of the turn is decided
    // "executed" / "execute_failed": a wake reported, then died before saving. Running again reuses the payment key.
    const approved = ["approved", "executed", "execute_failed"].includes(status);
    responses.push({ type: "tool-approval-response", approvalId, approved, reason: `${status} in Impri` });
  }

  // One wake per decision: a second process stops here instead of running the tool again.
  await mkdir("claims", { recursive: true });
  try {
    await writeFile(`claims/${open[0].approvalId}`, String(process.pid), { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return "claimed by another wake";
    throw err;
  }

  conv.messages.push({ role: "tool", content: responses });
  const result = await step(conv.messages); // approved calls run here, denied ones reach the model as denied
  conv.messages.push(...result.responseMessages);

  // Report before saving: once the history is saved, this approval is no longer open and no wake comes back to it.
  for (const m of result.responseMessages) {
    if (m.role !== "tool") continue;
    for (const part of m.content) {
      if (part.type !== "tool-result" || part.output.type === "execution-denied") continue;
      const req = open.find((o) => o.toolCallId === part.toolCallId);
      if (!req) continue;
      const failed = part.output.type === "error-text" || part.output.type === "error-json";
      const res = await fetch(`${IMPRI}/v1/actions/${conv.cards[req.approvalId]}/result`, {
        method: "POST",
        headers,
        body: JSON.stringify({ status: failed ? "execute_failed" : "executed", payload: { output: part.output } }),
      });
      if (!res.ok) console.warn(`Impri /result answered ${res.status} for ${conv.cards[req.approvalId]}`);
    }
  }
  await save(id, conv);
  await openCards(id, conv); // the model may have asked for another approval
  return result.text;
}
```

`rejected` and `expired` become `approved: false`, and the model receives `{"type":"execution-denied","reason":"rejected in Impri"}` as the tool result. After an approved run, `wake()` reports it through `POST /v1/actions/:id/result` (`executed` with the receipt, or `execute_failed` with the error text) before it saves the history, so the inbox and the [audit log](audit-log.md) show what happened, not only what was approved.

---

## What we measured

| Case | Result |
|---|---|
| Approve, then wake | 2 model calls, 1 refund, card `executed` with the receipt |
| Reject, or let the card expire | 0 refunds; the model got `execution-denied` with the reason |
| Two refunds in one turn, only one answered | SDK ran the approved refund, then threw `AI_MissingToolResultsError` |
| Two wakes at once, no claim | refund ran twice for 6 of 6 tickets; the second `/result` got `409` |
| Two wakes at once, claim file | refund ran once for 6 of 6; the other wake returned "claimed by another wake" |
| Stored amount changed to $999.99 after the card showed $120.00, no secret | refunded $999.99 |
| Same change with `experimental_toolApprovalSecret` | `AI_InvalidToolApprovalSignatureError`, nothing paid |

Three of these shaped the code:

1. **Wait for every call of the turn.** Answering only the decided card runs it and then fails the call, so the refund happens and the history never records it. `wake()` returns "still pending" until every card of the turn is decided.
2. **Claim before you resume.** Two wakes reading the same history both run the tool. The `wx` file is an atomic claim on one machine; with several workers, use a unique row in your database. If a wake dies after claiming, delete the claim: the next wake runs the call again under the same payment idempotency key, and counts a card already `executed` as approved.
3. **Set the secret when the history is stored.** Whoever can write your conversation store can change the input after the card was opened. With a secret, the signature "binds the approval to the exact tool name, tool call ID, and input arguments". `start()` and `wake()` need the same value.

---

## What Impri is and isn't doing here

Impri never runs the refund: the AI SDK runs `execute` in your process. Impri holds the card, records the decision, expires it after `expires_in` and stores the outcome you report. When the user in a chat approves their own action, `useChat` alone is enough; Impri is for approvals that belong to someone else.

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key and run `start()` with a stand-in `payments.refund`: the card appears in your inbox, and the next `wake()` after you approve finishes the run. To keep everything local, follow [Self-hosting](self-hosting.md) and set `IMPRI_BASE_URL=http://localhost:8484`. In LangGraph.js the same pattern is [a checkpointed interrupt with an approval inbox](human-in-the-loop-langgraph.md), and in Mastra [a requireApproval tool approved from a signed webhook](human-approval-mastra-agents.md); for a typed client, see the [TypeScript SDK](sdk-typescript.md).
