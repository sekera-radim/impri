<!-- title: Approve AI agent payments, invoices and expenses -->
<!-- description: Keep every payment, vendor bank change and invoice an AI agent proposes pending until a person approves it, with an audit log of who decided and when. -->
<!-- eyebrow: For finance and back-office teams -->
<!-- keywords: AI agent payment approval, accounts payable AI human in the loop, approve AI invoices, AI agent expense approval, vendor bank detail change approval -->

# Nothing gets paid until a person says yes

AI agents can now match invoices, file expenses and queue payouts. Impri keeps each payment, refund and vendor change in a pending state until someone on the finance team approves it, and records who decided.

## The risk

Finance agents read email, and email is where invoice fraud starts. A convincing message asking to "update our bank details" is exactly the kind of instruction an agent follows politely. Add duplicate invoices, a decimal in the wrong place, or a refund to the wrong customer, and the money is gone before anyone reviews the run.

Payments are also the hardest actions to undo. Recalling a transfer depends on the bank and on luck.

Auditors and controllers will ask the same question for every payment: who approved it? "The agent decided" is not an answer they accept.

## What Impri holds for approval

The agent prepares everything; a person releases it.

### Supplier payments and payouts
Payee, amount, account and the invoice reference are in the preview. A [rule](/docs/rules) can escalate anything above a threshold: webhook channels then get an `escalate` flag your receiver can use to page whoever approves large amounts. See [payments and charges](/docs/approve-ai-agent-payments-and-charges).

### Changes to vendor bank details
The classic invoice-fraud step. Hold every one of them, with the old and new details side by side.

### Invoices sent to customers
Line items and totals checked before the customer sees them. See [expense reports and invoices](/docs/approve-ai-agent-expense-reports-and-invoices).

### Expense reports
The agent assembles the report and receipts; a person approves the reimbursement.

### Refunds and credit notes
Money leaving in the other direction gets the same check. See [refunds and payments](/use-cases/refunds-and-payments).

## How it fits your stack

- **The agent keeps the work, not the final say.** It proposes the payment to Impri, waits for the decision, and only then calls the bank or payment API.
- **Thresholds instead of approving everything.** Rules can auto-approve small, known items and hold or escalate the rest by amount, payee or kind.
- **Expiry.** An approval request nobody answered doesn't execute a week later; set how long it stays valid.
- **Retries flagged.** The agent can mark a payment as not safe to retry and add an undo note, so the reviewer knows what a second run would mean.
- **A record per decision.** The [audit log](/docs/audit-log) holds the proposal, the decision, any edit and the result the agent reported, and it can be exported. Chat-button decisions record the approver's name; web-inbox decisions record which API key decided.

## What Impri does not do

- It does not enforce a two-person rule yet. The API accepts a "require 2 approvers" rule, but the first approval decides the action. If your policy needs two different people on one payment, Impri does not do that today. See the [maker-checker pattern](/docs/maker-checker-pattern-for-ai-agents).
- It is not an accounting system or a payment provider, and it holds no certification such as SOC 2. It doesn't replace your controls; it gives the agent a place to stop.
- The gate holds only if the payment call runs after approval. Keep bank and payment credentials behind that step.

## CTA

Start by holding vendor bank changes and payouts. Free covers 100 approvals a month, no card; Team ($29/mo) is unlimited.
