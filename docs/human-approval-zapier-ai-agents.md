# Human Approval for Zapier AI Steps, Agents and MCP

Zapier's own approval options for AI steps, agents and MCP compared, plus a tested two-Zap gate that sends only the email a person approved, edits included.

If one Zap needs a yes before it acts and your reviewers work in Zapier, use Zapier's built-in **Request Approval** step: no code. If the same people also approve actions from agents outside Zapier, or the AI must not be able to skip the check, put the action behind an approval inbox. Below: what each Zapier option holds, and two Zaps we ran on 2026-12-05.

---

## What Zapier itself offers

| Where the AI acts | Zapier's check | Who enforces it |
|---|---|---|
| A step in a Zap | [Human in the Loop](https://help.zapier.com/hc/en-us/articles/38731463206029) → Request Approval pauses a Classic Zap run and notifies by email, Slack or another Zap; the reviewer can approve, decline or change the data | Zapier. Paid plans; reviewers log in with a Zapier account |
| AI by Zapier with tools | "Require approval before running" per tool, with an email link to review ([Zapier blog](https://zapier.com/blog/safe-trustworthy-ai-agents/)) | Zapier |
| Zapier Agents | An instruction in the agent's prompt to ask for confirmation before continuing ([help](https://help.zapier.com/hc/en-us/articles/41776074420493)) | The model following its prompt |
| Zapier MCP | Your MCP client asks you to approve a tool run; Zapier's guide suggests approving for the whole session ([docs](https://docs.zapier.com/mcp/get-started/your-first-mcp-workflow)) | Your MCP client |

One setting decides whether Request Approval is a gate: its timeout. With **Skip and continue**, "if the user does not review in time, the Classic Zap will continue running without a response" ([Request Approval](https://help.zapier.com/hc/en-us/articles/38731463206029)). For a step that sends or writes, pick **End run**.

Can Zapier MCP enforce an approval before an agent updates CRM records? Not by itself. Its Human in the Loop actions are available as MCP tools too, but the model decides whether to call them. A check the agent can't skip sits where the agent can't reach: leave the CRM write out of its Zapier MCP actions, let the agent only propose the change (an agent that makes HTTP calls can open a card the way Zap 1 does) and let a Zap like Zap 2 do the write. If the agent runs your own code against HubSpot, the same gate takes [two short scripts](approve-ai-agent-crm-updates.md).

## When an inbox outside Zapier fits

- The same people approve actions from Claude Code, a Python agent or a cron job, and want one queue and one [audit log](audit-log.md) for all of them, Zaps included.
- Reviewers decide from the inbox or from Slack, Telegram or Discord buttons ([notifications](notifications.md)).
- The step that sends must not run at all unless a person said yes, and must not run twice.

## The two Zaps

**Zap 1** (proposes): your trigger → the AI step that writes the draft → **Code by Zapier (Run JavaScript)** with Input Data `lead_id`, `company`, `to`, `subject`, `draft`, `callback_url` (Zap 2's hook URL) and `impri_key`. It opens a card and ends; nothing waits.

```javascript
const res = await fetch('https://api.impri.dev/v1/actions', {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${inputData.impri_key}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    kind: 'email.send',
    title: `Outreach email to ${inputData.company}`,
    preview: { format: 'markdown', body: inputData.draft },
    payload: { to: inputData.to, subject: inputData.subject },
    editable: ['preview.body'],
    idempotency_key: `zap-outreach-${inputData.lead_id}`,
    callback_url: inputData.callback_url,
    expires_in: 6 * 3600,
  }),
});
if (!res.ok) throw new Error(`Impri answered ${res.status}: ${await res.text()}`);
const card = await res.json();
return { action_id: card.id, status: card.status, inbox_url: card.inbox_url };
```

`idempotency_key` comes from the trigger, so a replayed run gets the same card back instead of a second one. Only `preview.body` is editable; recipient and subject travel in `payload`, which the reviewer can't change.

**Zap 2** (executes): **Webhooks by Zapier → Catch Raw Hook** (it keeps the raw body and the headers, which the signature check needs) → **Code by Zapier** → **Filter** (continue only if `proceed` is `yes`) → **Gmail → Send Email** with `to`, `subject` and `body` from the Code step. Input Data: `raw_body`, the `X-Impri-Signature`, `X-Impri-Timestamp` and `X-Impri-Nonce` headers as `signature`, `timestamp` and `nonce`, `webhook_secret` (the project's signing secret, see [Webhooks](webhooks.md)) and `impri_key`.

```javascript
const crypto = require('crypto');

// 1. Is this delivery from Impri? Same check as in Impri's webhook docs.
const expected = 'sha256=' + crypto
  .createHmac('sha256', inputData.webhook_secret)
  .update(`${inputData.timestamp}.${inputData.nonce}.${inputData.raw_body}`)
  .digest('hex');
const received = Buffer.from(String(inputData.signature || ''));
const fresh = Math.abs(Date.now() / 1000 - Number(inputData.timestamp)) <= 300;
if (!fresh || received.length !== expected.length ||
    !crypto.timingSafeEqual(received, Buffer.from(expected))) {
  return { proceed: 'no', reason: 'signature check failed' };
}

// 2. Only an approved card goes further. Pending, rejected, expired and
//    executed deliveries end here.
const event = JSON.parse(inputData.raw_body);
if (event.status !== 'approved') return { proceed: 'no', reason: `card is ${event.status}` };

// 3. Read the card itself: recipient, subject and the reviewer's final text.
const url = `https://api.impri.dev/v1/actions/${encodeURIComponent(event.action_id)}`;
const headers = {
  Authorization: `Bearer ${inputData.impri_key}`,
  'Content-Type': 'application/json',
};
const card = await (await fetch(url, { headers })).json();
if (card.status !== 'approved') return { proceed: 'no', reason: `card is ${card.status}` };

// 4. Claim it. Impri accepts a result only while the card is approved, so a
//    second delivery of the same decision gets 409 and sends nothing.
const claim = await fetch(`${url}/result`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ status: 'executed', detail: 'claimed by Zapier, sending' }),
});
if (claim.status === 409) return { proceed: 'no', reason: 'already claimed' };
if (!claim.ok) throw new Error(`Impri answered ${claim.status} to the claim`);

return {
  proceed: 'yes',
  to: card.payload.to,
  subject: card.payload.subject,
  body: card.decision.final_preview.body,
};
```

Zapier "advises against inputting sensitive information such as api_key in Code or Webhook steps as plain text" and suggests a private app on its Developer Platform instead ([Code examples](https://help.zapier.com/hc/en-us/articles/8496197098253)). The Input Data fields above are plain text, so use a key with only the `propose` scope: it cannot decide cards. It still reads every card in the project, so guard it like the Gmail connection. Webhooks by Zapier needs a paid plan, and a Code step gets 1 second on the Free plan.

## What we ran, and what it showed

We did not run this inside Zapier. We ran both Code steps as printed (only the API host changed) on Node 22, the version [Zapier names](https://help.zapier.com/hc/en-us/articles/8496310939021) for Code steps, with `inputData` and `return` as Zapier documents them, against a local Impri server. A small receiver stood in for Catch Raw Hook (200 at once, raw body and headers passed to Zap 2's code); the Filter and the send were a log line. Ten cards in two runs, twenty deliveries:

- **Zap 2 runs before anyone decides.** Impri posts to `callback_url` when the card is created, with status `pending`. Step 2 ends that run.
- **A quick approval arrives twice.** Deliveries go out once a minute and carry the card's status at send time, so a card approved within the first minute got a second delivery in the same batch. A copy of Zap 2 without step 4 sent the same email twice. With step 4, one email went out and the second run ended with `already claimed`, or with `card is executed` when the claim landed before that delivery was sent.
- **The reviewer's edit is what went out.** The approved text came from `decision.final_preview.body`; without an edit, that is the original draft.
- **Rejected and expired cards** got one delivery each and sent nothing.
- **Re-running Zap 1 for the same lead** returned the same card, also after the email had gone out.
- **Forged deliveries stopped at step 1:** a wrong secret, a valid signature 10 minutes old, missing headers. A replayed `approved` body for a card already sent stopped at step 3.
- Reporting the result triggers no further delivery.

The claim comes before the send. If the Gmail step fails, the card already says `executed` and a replay of that run stops at step 3: resend that one by hand. A failed run shows up in your Zap history; a duplicate email can't be taken back.

## What Impri does here, and what it doesn't

Impri holds the card, notifies your reviewers, records who decided and when, and posts the webhook. It doesn't run Zaps, send the email or judge the draft: Gmail sends, from Zap 2. The gate holds only while Zap 2 is the one Zap that can send these emails.

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key with the `propose` scope, put Zap 2's hook URL into Zap 1's `callback_url`, and run Zap 1 once: the card appears in your inbox. A self-hosted Impri works too if Zapier can reach it over the internet ([Self-hosting](self-hosting.md)). For the same pattern without Zapier, see [How to add human approval to an AI agent](how-to-add-human-approval-to-an-ai-agent.md).
