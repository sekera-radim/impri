<!-- title: Human approval for AI sales agents and CRM updates -->
<!-- description: Hold AI SDR emails and CRM changes until someone on the sales team approves them, so a bad merge or a wrong first touch never reaches the pipeline. -->
<!-- eyebrow: For sales and RevOps teams -->
<!-- keywords: AI SDR approval, approve AI sales emails, AI agent CRM update approval, HubSpot AI agent human in the loop, Salesforce AI agent approval -->

# Keep AI SDRs and CRM agents from writing to your pipeline unchecked

AI agents now write outbound, update deals and clean up contacts around the clock. Impri holds the first email to a prospect and every risky CRM change until someone on the team approves it.

## The risk

Outbound is unforgiving. A hallucinated detail in a "personalised" first email to a real prospect burns that lead, and a few hundred of them hurt your sending domain. Follow-ups that ignore an unsubscribe or a "not interested" reply are worse.

The CRM is the other half. An agent that merges the wrong contacts, moves deals to Closed Lost in bulk or reassigns owners leaves a mess that RevOps untangles for days, and the forecast is wrong in the meantime. Most CRMs have no undo for a bulk update.

The agent is useful precisely because it works without being watched. That's also why its mistakes travel far before anyone sees them.

## What Impri holds for approval

Routine enrichment can flow through on its own; the steps that touch prospects or reshape the pipeline wait.

### First-touch outbound emails
The rep sees the prospect, the subject and the full body, edits a line if needed, and approves. The edited version is the one the agent sends. See [approving emails before your agent sends them](/docs/approve-emails-before-your-ai-agent-sends-them).

### Deal stage, amount and owner changes
Changes in HubSpot or Salesforce show the fields before and after. See [CRM updates](/docs/approve-ai-agent-crm-updates) and [Salesforce updates](/docs/approve-ai-agent-salesforce-updates).

### Contact merges and bulk edits
A merge or a bulk update waits for a yes, with the affected records listed in the preview by the agent.

### Quotes with non-standard discounts
A [rule](/docs/rules) lets list-price quotes through and holds anything above your discount threshold.

### Meetings booked on a prospect's calendar
Invites and reschedules go out after a check. See [calendar changes](/docs/approve-ai-agent-calendar-changes).

## How it fits your stack

- **The agent keeps its CRM access.** It proposes the change to Impri, waits, and makes the CRM call itself once approved. Works over the REST API and SDK, the MCP server, [n8n](/docs/human-approval-n8n-ai-agent) or [Zapier](/docs/human-approval-zapier-ai-agents).
- **Approvals in the sales channel.** Slack, Telegram or Discord cards with Approve and Reject buttons for the people you allow-list, or the web inbox on a phone.
- **Batches.** Twenty similar follow-ups can be reviewed and [approved together](/docs/approve-multiple-ai-agent-actions-at-once).
- **Rules keep the inbox small.** Auto-approve low-risk kinds such as enrichment notes, hold outbound and bulk changes.
- **Who approved what.** The [audit log](/docs/audit-log) keeps the proposal, the decision and any edit, with the approver's name for chat-button decisions.

## What Impri does not do

- It doesn't sync with your CRM, send sequences or check deliverability. Your agent and your sending tool still do that.
- It doesn't know your do-not-contact list unless the agent puts that information in the preview.
- The gate holds only if the CRM or email call runs after approval. Keep those credentials behind that step.

## CTA

Gate your agent's first emails before they go out. Free covers 100 approvals a month, no card; Team ($29/mo) is unlimited.
