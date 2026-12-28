# Approval Gates for AI Agent CRM Updates

Approval gates for AI agent CRM updates: show each field before and after, let a person approve, and write to HubSpot only if the deal has not moved since.

The gate has to sit where the agent can't go around it. Give the agent a read-only CRM token, let it propose the change as a card, and keep the write token in a separate script that reads approved cards. Below: which HubSpot connections already ask a person, and two short scripts for the one that doesn't.

---

## Who asks before the write happens?

| How the agent reaches the CRM | What asks a person | Who holds the line |
|---|---|---|
| HubSpot's remote MCP server | `manage_crm_objects` shows a summary of proposed changes and requires confirmation ([tool reference](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/remote-mcp-server-tools)) | The chat; "the prompt depends on the client" ([HubSpot's comparison](https://developers.hubspot.com/docs/getting-started/work-with-agents/ways-to-work-with-agents)) |
| HubSpot's Agent CLI (beta) | `--dry-run` on every write; destructive commands also need a digest from a dry run (same comparison) | Whoever runs the command, which can be the agent |
| HubSpot's REST API | Nothing: "No built-in confirmation" (same comparison) | You |
| Zapier MCP | Your MCP client's prompt ([details](human-approval-zapier-ai-agents.md)) | The client |

HubSpot's documentation, read on 2026-12-28. If you update a few records from a chat window, the built-in confirmation is enough. An agent that runs on a schedule or on incoming email has nobody in the chat, and it usually uses the REST API. That is the case for a gate of your own.

---

## Which CRM changes need approval?

| Change | Wait for a person? |
|---|---|
| Add a note, log a call | No |
| Fill an empty field | Usually not |
| Change deal stage, amount or owner | Yes: forecasts and commissions read them |
| Merge two records | Always: HubSpot says it is [not possible to unmerge](https://knowledge.hubspot.com/records/merge-records) |

---

## The agent proposes: old and new value side by side

The agent passes a deal id, the new values, its reason and the call or email that caused the change. The script reads the current values from HubSpot, so the "before" on the card is never the model's memory. Its token needs only `crm.objects.deals.read`, and its Impri key only the `propose` scope, which cannot approve ([API keys](api-keys.md)).

```python
# propose.py: what the agent may call. HUBSPOT_READ_TOKEN has crm.objects.deals.read only.
import json
import os
import sys

import httpx

FIELDS = ("dealstage", "amount", "hubspot_owner_id")  # what the agent may propose to change
hubspot = httpx.Client(base_url=os.environ.get("HUBSPOT_URL", "https://api.hubapi.com"), timeout=15,
                       headers={"Authorization": f"Bearer {os.environ['HUBSPOT_READ_TOKEN']}"})
impri = httpx.Client(base_url=os.environ.get("IMPRI_URL", "https://api.impri.dev"), timeout=15,
                     headers={"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"})


def propose(deal_id: str, new: dict[str, str], reason: str, source: str) -> str:
    if not deal_id.isdigit() or not set(new) <= set(FIELDS):
        raise ValueError("unknown deal id or field")
    deal = hubspot.get(f"/crm/objects/2026-09/deals/{deal_id}",
                       params={"properties": ",".join(("dealname", *FIELDS))}).raise_for_status().json()
    now = {field: deal["properties"].get(field) or "" for field in FIELDS}
    changes = {f: {"from": now[f], "to": str(v)} for f, v in new.items() if str(v) != now[f]}
    if not changes:
        return "nothing to change"
    name = " ".join((deal["properties"].get("dealname") or deal_id).split())[:200]
    rows = "\n".join(f"- `{f}`: `{c['from'] or 'empty'}` → `{c['to']}`" for f, c in changes.items())
    card = impri.post("/v1/actions", json={
        "kind": "crm.deal.update",
        "title": f"{name}: change {', '.join(changes)}",
        "preview": {"format": "markdown", "body": f"{rows}\n\nThe agent's reason: {reason}"},
        "payload": {"deal_id": deal_id, "changes": changes},
        "editable": ["payload.changes.amount.to"] if "amount" in changes else [],
        "idempotency_key": f"crm/{deal_id}/{source}",  # the call or email that caused it
        "expires_in": 24 * 3600,
    }).raise_for_status().json()
    return card["id"]


if __name__ == "__main__":
    print(propose(sys.argv[1], json.loads(sys.argv[2]), reason=sys.argv[3], source=sys.argv[4]))
```

```bash
python propose.py 81 '{"dealstage": "closedwon", "amount": "30000"}' "Signed order form in the thread" call-8812
```

The card reads `dealstage: contractsent → closedwon` and `amount: 25000 → 30000`. In the inbox the reviewer can correct the new amount before approving; the stage can only be approved or rejected. The approved amount is then in the card's `payload`; the preview keeps the text the agent sent.

---

## A separate script writes, once the card is approved

```python
# apply.py: run every minute by cron. The only place that has HUBSPOT_WRITE_TOKEN.
import os

import httpx

hubspot = httpx.Client(base_url=os.environ.get("HUBSPOT_URL", "https://api.hubapi.com"), timeout=15,
                       headers={"Authorization": f"Bearer {os.environ['HUBSPOT_WRITE_TOKEN']}"})
impri = httpx.Client(base_url=os.environ.get("IMPRI_URL", "https://api.impri.dev"), timeout=15,
                     headers={"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"})


def apply(card: dict) -> tuple[str, str]:
    deal, changes = f"/crm/objects/2026-09/deals/{card['payload']['deal_id']}", card["payload"]["changes"]
    found = hubspot.get(deal, params={"properties": ",".join(changes)})
    if found.status_code == 404:
        return "execute_failed", "the deal no longer exists"
    now = {field: found.raise_for_status().json()["properties"].get(field) or "" for field in changes}
    if all(now[f] == c["to"] for f, c in changes.items()):
        return "executed", "already set"  # an earlier run wrote it and died before reporting
    moved = [f"{f} is now {now[f] or 'empty'}" for f, c in changes.items() if now[f] != c["from"]]
    if moved:
        return "execute_failed", "changed since the proposal: " + ", ".join(moved)
    answer = hubspot.patch(deal, json={"properties": {f: c["to"] for f, c in changes.items()}})
    if answer.status_code == 400:
        return "execute_failed", "HubSpot refused the value"
    answer.raise_for_status()
    return "executed", "written"


cards = impri.get("/v1/actions", params={"status": "approved", "kind": "crm.deal.update", "limit": 100})
for card in cards.raise_for_status().json()["items"]:
    try:
        status, detail = apply(card)
        impri.post(f"/v1/actions/{card['id']}/result",
                   json={"status": status, "detail": detail, "payload": {"detail": detail}}).raise_for_status()
    except httpx.HTTPError as error:  # 403, 429, 5xx, no network: the card stays approved for the next run
        print(card["id"], "not finished:", error)
        continue
    print(card["id"], status, detail)
```

An approval can come hours after the proposal, and a rep may have moved the deal by then. HubSpot's update call documents no "only if unchanged" option, so the script compares the deal with the card right before it writes. A change in the moment between that check and the write would still be overwritten. Salesforce can refuse such a write itself; see [Salesforce updates](approve-ai-agent-salesforce-updates.md).

---

## What happened when we broke it

We ran both scripts against a local Impri server and a stand-in for HubSpot's deal endpoints on 2026-12-28, not against a real HubSpot account.

| Case | Written to the deal | Card afterwards |
|---|---|---|
| Not decided yet | Nothing | pending |
| Rejected | Nothing | rejected |
| Approved | Stage and amount, once; a second run finds no card | executed |
| Reviewer changed the amount to 28000 | 28000 | executed |
| Deal moved to `closedlost` before the script ran | Nothing | execute_failed, "dealstage is now closedlost" |
| The write landed but the answer was a 503 | Once; the card stays approved, and the next run sees the values and only reports | executed, "already set" |
| HubSpot answers 503 for one card, another card waits | The other card is written in the same run | approved, then executed |
| Reviewer typed `28,000` | Nothing, the stand-in answered 400 | execute_failed |
| Agent sent the same proposal twice | Nothing | one card |
| Agent tried to approve with its own key | Nothing | 403, still pending |

A card that ends as `execute_failed` is not retried. The agent has to propose again with a new source, against the values the deal has now.

---

## What this does not do

- Impri holds the card and the decision. It doesn't know your pipeline, check that a stage change makes sense or call HubSpot.
- The gate holds only while the write token stays out of the agent's reach. An agent with a shell on the same machine could read it, so run `apply.py` under another user or on another host.
- Merges need their own script: there is no old value to compare, and no way back.

To try it, [create a free Impri account](https://app.impri.dev/?signup=1), make a `propose` key and run `propose.py` on a test deal, or [host Impri yourself](self-hosting.md). For many small updates at once, see [approving in batches](approve-multiple-ai-agent-actions-at-once.md).
