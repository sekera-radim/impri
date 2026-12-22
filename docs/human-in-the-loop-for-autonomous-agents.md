# Human-in-the-Loop for Autonomous AI Agents

An autonomous agent shouldn't stop and wait for a person. Let it propose risky actions as cards, keep working, and let an executor run what a human approves.

---

## Why a blocking gate stalls an autonomous loop

The usual approval wrapper creates a card and then polls inside the tool until someone decides. That's fine for a chat assistant that makes one call. An autonomous agent plans its own steps: search, read, summarise, draft, send, and again for the next lead. With a blocking gate, the whole run sits at the first email until a person opens the inbox, and an Impri card waits up to 72 hours by default.

Two more problems show up in long loops. When the agent replans, it often decides to send the same email again in new words, and the reviewer gets a second card for the same person. And a loop that hits a run of leads can put twenty cards in front of one reviewer before anyone has looked at the first.

## The pattern: propose, carry on, execute elsewhere

Split the side effect into three parts:

1. **The agent's tool only proposes.** It creates the Impri card and returns at once with "pending". The model keeps researching.
2. **The loop reads decisions between steps** and tells the model what happened: sent, rejected, expired.
3. **A separate executor** sends what a person approved, with their edits, and reports the result to Impri.

The examples are TypeScript ES modules for Node 20 or later, with plain `fetch` against the REST API. First a small helper both sides share:

```ts
// impri.ts
export const KIND = "outreach.email";
const API = process.env.IMPRI_BASE_URL ?? "https://api.impri.dev";

export async function impri(path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(API + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${process.env.IMPRI_API_KEY}`,
      "Content-Type": "application/json",
    },
  });
  if (!res.ok) throw new Error(`Impri ${res.status}: ${await res.text()}`);
  return res.json();
}
```

## The proposal tool

```ts
// outreach-tools.ts
import { impri, KIND } from "./impri.js";

const MAX_WAITING = 5;
const FINAL = ["executed", "rejected", "expired", "execute_failed"];
const UPDATES: Record<string, string> = {
  approved: "approved; it will be sent shortly",
  executed: "sent",
  rejected: "rejected by a person; don't contact this recipient again in this run",
  expired: "nobody decided within 24 hours; it was not sent",
  execute_failed: "approved, but sending failed; it will not be retried",
};

export function outreachTools(runId: string) {
  const proposals = new Map<string, { id: string; to: string; status: string }>();

  async function proposeEmail(args: { to: string; subject: string; body: string }) {
    const to = args.to.trim().toLowerCase();
    const subject = args.subject.replace(/\s+/g, " ").trim().slice(0, 200);
    const key = `${runId}:${to}`;
    const waiting = [...proposals.values()].filter((p) => p.status === "pending").length;
    if (!proposals.has(key) && waiting >= MAX_WAITING) {
      return { status: "refused", note: `${waiting} emails already wait for a person. Propose no more; finish the research.` };
    }
    const card = await impri("/v1/actions", {
      method: "POST",
      body: JSON.stringify({
        kind: KIND,
        title: `Outreach email to ${to}: ${subject}`,
        preview: { format: "plain", body: args.body },
        payload: { to, subject, run_id: runId },
        editable: ["preview.body"],
        idempotency_key: key,
        expires_in: 24 * 3600,
      }),
    });
    proposals.set(key, { id: card.id, to, status: card.status });
    if (card.status === "pending") {
      return { status: "pending", note: "A person will review this email. Don't propose it again; carry on." };
    }
    return { status: card.status, note: UPDATES[card.status] };
  }

  async function checkProposals(): Promise<string[]> {
    const updates: string[] = [];
    for (const p of proposals.values()) {
      if (FINAL.includes(p.status)) continue;
      const { status } = await impri(`/v1/actions/${p.id}`);
      if (status !== p.status) {
        p.status = status;
        updates.push(`Email to ${p.to}: ${UPDATES[status]}`);
      }
    }
    return updates;
  }

  const stillWaiting = () =>
    [...proposals.values()].filter((p) => p.status === "pending").map((p) => p.to);

  return { proposeEmail, checkProposals, stillWaiting };
}
```

Three details carry the design. The idempotency key is the run plus the recipient, not the text: when the model proposes the same person again in other words, Impri returns the existing card with a 200 instead of creating a second one, and the tool tells the model that card's status, including "rejected". Keep the run id when you restart a crashed run and the same proposals fold into the same cards. The cap of five waiting cards stops a runaway loop from burying the reviewer. And the subject is flattened to one line because Impri refuses a title with a line break.

## The loop

```ts
// agent.ts
import { outreachTools } from "./outreach-tools.js";
import { decideNextStep, webSearch, readPage } from "./my-agent.js"; // your model call and read-only tools

export async function runAgent(task: string, runId: string) {
  const outreach = outreachTools(runId);
  const tools: Record<string, (args: any) => Promise<unknown>> = {
    web_search: (a) => webSearch(a.query),
    read_page: (a) => readPage(a.url),
    send_outreach_email: (a) => outreach.proposeEmail(a),
  };
  const history: string[] = [];
  for (let step = 0; step < 40; step++) {
    const updates = await outreach.checkProposals().catch((err) => {
      console.warn("Impri status check failed, retrying next step:", err);
      return [];
    });
    if (updates.length) history.push(`Updates on your emails:\n${updates.join("\n")}`);
    const next = await decideNextStep(task, history);
    if (next.done) break;
    const tool = tools[next.tool];
    const result = tool
      ? await tool(next.args).catch((err) => ({ error: String(err) }))
      : { error: `unknown tool ${next.tool}` };
    history.push(`${next.tool} → ${JSON.stringify(result)}`);
  }
  return { waitingForAPerson: outreach.stillWaiting() };
}
```

`decideNextStep` is your model call with the tool definitions; the gate doesn't depend on which model or framework makes it. A failed Impri call becomes a tool error the model can retry, and a retried proposal lands on the same card, so one network blip doesn't end a long run. The model still sees a tool named `send_outreach_email`, but no code path in the agent sends anything. When the run ends, `waitingForAPerson` goes into the agent's report: those emails are sent only if someone approves them in the next 24 hours.

## The executor

```ts
// executor.ts — cron: * * * * * flock -n /tmp/outreach.lock node executor.js
import { impri, KIND } from "./impri.js";
import { sendEmail } from "./mailer.js"; // your email provider

let cursor = "";
do {
  const page = await impri(`/v1/actions?kind=${KIND}&status=approved&limit=100${cursor}`);
  for (const { id } of page.items) {
    const card = await impri(`/v1/actions/${id}`);
    const result = await sendEmail({
      to: card.payload.to,
      subject: card.payload.subject,
      text: card.decision.final_preview.body, // includes the reviewer's edit
      idempotencyKey: id,
    }).then(
      () => ({ status: "executed" }),
      (err) => ({ status: "execute_failed", detail: String(err).slice(0, 500) }),
    );
    await impri(`/v1/actions/${id}/result`, { method: "POST", body: JSON.stringify(result) });
  }
  cursor = page.has_more ? `&cursor=${encodeURIComponent(page.next_cursor)}` : "";
} while (cursor);
```

The executor only ever looks at approved cards, so a rejected or expired one can't be sent. Reporting the result moves the card out of `approved`, so the next pass skips it; the cursor walks past the first hundred when a backlog built up. A failed send is reported as `execute_failed` and not retried, because a retry of an email that half-went-out lands twice. `flock -n` keeps a slow pass from overlapping the next minute's, on one machine: run one executor, not one per host. If the result call itself fails after a send, the card stays approved and the next pass would send again: pass the action id to your provider's idempotency key where it has one.

## What we checked

In November 2026 we ran these files unchanged against a local Impri server, with a scripted model and a stub mailer:

| Case | What the agent got | What was sent |
|---|---|---|
| First proposal | `pending` within a second, kept researching | nothing |
| Same recipient again, new wording | the same card | nothing |
| Impri response lost, model retries | a tool error, then the same card | nothing |
| Sixth waiting email | `refused`, no card created | nothing |
| Approved with an edited body | "sent" on its next step | one email, the edited text |
| Rejected | "rejected"; a new proposal to that person got the rejected card back | nothing |
| No decision in 24 hours | "expired" | nothing |
| Provider error | "sending failed" | nothing, not retried |
| Two executor passes at once | not involved | one email |
| 120 approved cards waiting | not involved | 120 emails in one pass, each once |

## Boundaries

Impri holds the card, notifies the reviewer and records the decision. It doesn't plan steps, choose which tools are risky or run the send: the executor does. The agent can't read why a card was rejected (`GET /v1/actions/:id` returns the verdict, not a comment), so the model learns only that a person said no. Give the executor and the agent their own keys, make the agent's a `propose` key, and keep any generic HTTP tool away from the agent: an `actions` key can decide cards too, as [preventing prompt injection from executing actions](prevent-prompt-injection-from-executing-actions.md) explains. For the single-call version of the gate, see [how to add human approval to an AI agent](how-to-add-human-approval-to-an-ai-agent.md); for a run that must stop, see [blocking vs polling](blocking-vs-polling-for-human-approval.md).

## Next step

[Start free on the cloud](https://app.impri.dev/?signup=1) or [self-host Impri](quickstart.md) with `docker compose`. Create a key for the agent, point `IMPRI_API_KEY` at it, and put the executor on a one-minute cron. Your first outreach card shows up in the inbox while the agent keeps working.
