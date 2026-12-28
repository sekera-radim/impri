# Approve AI Agent Salesforce Updates Before They Save

Give an AI agent write access to your CRM without giving it blast radius — gate every Salesforce record update behind a human approval with Impri.

---

## The problem: agents that write to Salesforce

A CRM enrichment agent reads inbound emails, call transcripts, or a data provider, then writes back to Salesforce: updating a Contact's title, changing an Opportunity stage, appending a Note. Read access is low risk. Write access is not — a bad enrichment run can silently corrupt account data across thousands of records before anyone notices, and Salesforce audit trails tell you *what* changed, not whether it was *correct*.

The fix isn't "review changes after the fact" in a report nobody reads. It's stopping the write from happening until a person on the sales or ops team has actually looked at the proposed value.

## What "approval" means for a CRM update

Impri sits between the agent's decision and the Salesforce API call. The agent doesn't update the Account itself: it proposes the change as a card, and the update runs only if the card is `approved`. The reviewer sees the record name, the field, the current value read from Salesforce and the proposed one.

```python
import os
from email.utils import format_datetime
from datetime import datetime, timezone

import requests
from simple_salesforce import Salesforce
from simple_salesforce.exceptions import SalesforceError

IMPRI = os.environ.get("IMPRI_URL", "https://api.impri.dev")
HEADERS = {"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"}


def propose_account_update(sf: Salesforce, account_id: str, field: str, new_value: str, source: str) -> str:
    account = sf.Account.get(account_id)
    seen = datetime.strptime(account["LastModifiedDate"], "%Y-%m-%dT%H:%M:%S.%f%z")
    resp = requests.post(f"{IMPRI}/v1/actions", headers=HEADERS, timeout=15, json={
        "kind": "salesforce.record.update",
        "title": f"Update {field} on {account['Name']}",
        "preview": {"format": "markdown", "body": f"`{field}`: `{account[field]}` → `{new_value}`"},
        "payload": {
            "account_id": account_id,
            "field": field,
            "new_value": new_value,
            "seen": format_datetime(seen.astimezone(timezone.utc), usegmt=True),
        },
        "target_url": f"https://{sf.sf_instance}/{account_id}",
        "editable": ["payload.new_value"],
        "idempotency_key": f"sf/{account_id}/{source}",  # the email or call that caused it
        "expires_in": 21600,  # 6 h: stale enrichment isn't worth applying
    })
    resp.raise_for_status()
    return resp.json()["id"]


def apply_if_approved(sf: Salesforce, action_id: str) -> str:
    resp = requests.get(f"{IMPRI}/v1/actions/{action_id}", headers=HEADERS, timeout=15)
    resp.raise_for_status()
    card = resp.json()
    if card["status"] != "approved":
        return card["status"]  # pending, rejected, expired or already executed: no write
    change = card["payload"]
    status = "executed"
    try:
        sf.Account.update(change["account_id"], {change["field"]: change["new_value"]},
                          headers={"If-Unmodified-Since": change["seen"]})
    except SalesforceError as error:
        if error.status not in (400, 404, 412):  # 412: somebody changed the record since the proposal
            raise
        status = "execute_failed"
    requests.post(f"{IMPRI}/v1/actions/{action_id}/result", headers=HEADERS, timeout=15,
                  json={"status": status}).raise_for_status()
    return status
```

Call `apply_if_approved` from a scheduled job until it stops answering `pending`. The value that gets written comes from `payload.new_value`, never from the preview: the preview is the text of the card, and writing it to a field would put the whole card into Salesforce.

## What the human sees before approving

The card shows the field with both values, and `target_url` opens the record in Salesforce so the reviewer can check recent activity, the owner and related opportunities before deciding.

## Handling edits to the field values

`editable: ["payload.new_value"]` lets the reviewer fix the value in the inbox: the agent proposed "VP Engineering", the correct title is "VP of Engineering". Impri writes the correction into the card's `payload`, so the job reads the approved value from the same place whether it was edited or not.

## When somebody changes the record before the approval

An approval can come hours later, and a rep may have edited the account in between. Salesforce can refuse a stale write itself: a request with an `If-Unmodified-Since` header is processed only if the record hasn't changed since that date, otherwise the answer is `412 Precondition Failed` ([Salesforce docs](https://developer.salesforce.com/docs/platform/api-rest/guide/intro-rest-conditional-requests.html)). The code sends the `LastModifiedDate` the agent saw. Any edit to the record counts, not only one to the same field, and the header has a resolution of one second.

We ran the code on 2026-12-28 with a local Impri server and a stand-in for the Salesforce endpoint, not a real org: an approved value was written once, an edited value was written as edited, and an account changed after the proposal kept its newer value while the card ended as `execute_failed`.

## Where this fits in a bigger CRM agent

A single agent run against a stale contact list might propose hundreds of updates. Route them all to one inbox and use bulk decision (`POST /v1/actions/bulk-decision`) so a reviewer can approve a batch of clearly-correct updates at once and pull out the few that need individual attention, rather than clicking through each one. Pairing this with the [MCP integration](mcp.md) means the same agent code path can run from Claude Code during development and from a scheduled job in production without touching the approval logic.

## What Impri does not do here

Impri doesn't validate that the proposed Salesforce value is *correct* — it doesn't know your CRM schema or business rules. It also isn't a Salesforce-specific integration; there's no `salesforce.*` kind built in, `salesforce.record.update` above is just a label your code chooses for the audit log. And it doesn't stop the agent from calling the Salesforce API directly if the credential is available elsewhere in your code — the gate only holds if the write path is wrapped so `sf.Account.update(...)` is unreachable without an approved decision, as covered in [the SDK integrations guide](integrations.md).

On HubSpot, the same gate needs its own check for changed deals: see [approval gates for CRM updates](approve-ai-agent-crm-updates.md).

Next step: [create a free Impri account](https://app.impri.dev/?signup=1) or [run Impri yourself](self-hosting.md), make a `propose` key for the agent, and swap the direct writes in one enrichment job for the two functions above.
