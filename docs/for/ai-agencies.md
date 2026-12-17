<!-- title: Human approval for AI agents you build for clients -->
<!-- description: Run AI agents for clients without your name on their mistakes: a separate Impri inbox per client, approvals from Slack or Telegram, and an audit log. -->
<!-- eyebrow: For AI automation agencies -->
<!-- keywords: AI automation agency, AI agent approval for clients, human in the loop for agency AI agents, client-facing AI agent review, n8n agency approval step -->

# Ship client agents that ask before they act

You build the agent; your client's brand takes the hit when it misfires. Impri holds every client-facing action (posts, emails, invoices, CRM changes) until someone on your team approves it, with a separate inbox and audit log for each client.

## The risk

An agency runs the same kind of agent across five or fifteen client accounts. A solo founder can shrug off a rough email from their own inbox; you can't. One post in the wrong tone on a client's LinkedIn, one invoice with the wrong line items, one "personalised" email that names the wrong company, and the conversation is no longer about the agent. It's about the retainer.

Two things make it worse. A system prompt that says "always check with a human first" is a request, not a control: the model can skip it, and a client's customer can talk it out of it. And when something does go out, the client's first question is "who approved this?". Without a record you can only answer "the agent did".

Building a review screen per client is unbillable work, and it breaks the first time you change the agent.

## What Impri holds for approval

The agent proposes, a person on your team approves or edits, and only then does the agent act. Typical client-facing actions to hold:

### Posts on a client's social accounts
The agent drafts the LinkedIn, X or Instagram post; the account manager reads it, fixes a phrase if needed, and approves. The edited text is what gets published.

### Emails to the client's customers and leads
Replies, follow-ups and outbound go out only after approval. You see the recipient, subject and body in the card, not a summary of them.

### Invoices and estimates
Line items, totals and the recipient are in the preview, so a wrong amount is caught before the client's customer sees it.

### Changes in the client's CRM
Deal stage moves, contact merges and owner changes wait for a yes, with the fields that will change in the preview.

### Deliverables sent for client sign-off
Final copy or assets the agent submits to the client get your internal check first.

## How it fits your stack

- **One Impri project per client.** Each has its own API keys, inbox, audit log and notification channels, so client A's approvals never land in client B's channel. Plans are per project, so a quiet client can stay on Free.
- **Approve where your team already is.** Slack, Telegram and Discord cards have Approve and Reject buttons for people you allow-list; the web inbox works on a phone.
- **Works with what you build in.** An HTTP Request and a Wait node in [n8n](/docs/human-approval-n8n-ai-agent), a two-Zap gate in [Zapier](/docs/human-approval-zapier-ai-agents), the MCP server for Claude Code, Cursor or Codex, or the REST API and SDK.
- **Rules for the boring cases.** Auto-approve low-risk kinds and hold the rest with [rules](/docs/rules), so the inbox only shows what deserves a person.
- **A record per client.** The [audit log](/docs/audit-log) shows what the agent proposed, who decided, and what was edited. Button decisions from chat record the approver's name.

The full agency setup, with code: [human approval for AI agencies](/docs/human-approval-for-ai-agencies).

## What Impri does not do

- It is not a client portal or a white-label product. Approvals are for your team; if your contract needs the client's own sign-off, push that as a second action after your internal approval.
- Inside one project every channel sees every pending action. Separate clients by using separate projects.
- The gate holds only if the step that actually posts, sends or invoices runs after the approval. Keep the client's credentials behind that step.

## CTA

Start with one client. Free covers 100 approvals a month per project, no card. Busy accounts move to Indie ($9/mo) or Team ($29/mo, unlimited).
