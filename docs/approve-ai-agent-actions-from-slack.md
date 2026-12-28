# Approve AI Agent Actions From Slack

To approve AI agent actions from Slack, file each action as an Impri card: Slack shows Approve and Reject, and your code runs only what a person approved.

---

## Three things decide whether a Slack button is a gate

A button in a channel is only as good as the rules behind it: what the approver sees before clicking, who is allowed to click, and what happens when nobody does. Here is how the tools that offer Slack approval for agent actions answer those three, from their own docs as read on 2026-12-11:

| Tool | Your agent has to run on | The Slack message shows | Who may approve | When nobody answers |
|---|---|---|---|---|
| n8n | an n8n AI Agent node | the tool name and arguments you put in the message template | a user list you set; empty list = "anyone who can see the message" | "the workflow keeps waiting" |
| Agno | an Agno agent, team or workflow served by AgentOS | an interactive card in the thread | not stated; the docs say the buttons "are not an admin-role authorization system" | not stated |
| Gumloop | a Gumloop agent | tool, intent and key arguments, plus Open in Gumloop | the assigned approver | state is saved; execution limits still apply |
| Relevance AI | a Relevance AI agent with a Slack trigger | the tool and its parameters (changelog, 2026-01-19) | not stated | not stated |
| Zapier Human in the Loop | a Classic Zap (premium app) | your message, the fields you map and a link to the step | Zapier users you select, logged in to review (on Pro, only yourself) | a timeout you set: skip and continue, or end the run |
| GitLab Duo (19.5) | GitLab's own Slack agent | the tool and a readable rendering of the call, to the requester only | only the user who asked | not stated |
| Impri | any agent that can make an HTTP request or call an MCP tool | title, kind and a Review in Impri link to the card | the Slack user IDs on the channel's approver list | `expires_in` (300 s to 30 days); a sweep that runs once a minute then marks the card `expired` |

Every platform's Slack approval works for agents built on that platform. Impri is the gate for the agent you wrote yourself: a LangGraph graph, an OpenAI Agents SDK tool, a cron script or an MCP client. It never runs the action; your code does, after the click.

---

## Setting it up

1. **Connect a channel in approval mode.** On the cloud, **Add to Slack** in the notification settings; self-hosted, your own Slack app. The [Slack approval guide](slack-approval.md) has both.
2. **Add the approvers' Slack member IDs.** After Add to Slack the list holds only the person who connected Slack. A click from anyone not on it is refused and the card stays pending.

Every notification channel in a project receives every card: there is no per-agent routing, so give a team that approves different things its own project.

---

## The agent side: a refund that waits for a click

The refund tool files the refund instead of issuing it, waits for the decision, and issues exactly what the card holds:

```python
import os
import time

import httpx

IMPRI = os.environ.get("IMPRI_BASE", "https://api.impri.dev")
HEADERS = {"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"}


def propose_refund(order_id: str, amount: str, reason: str) -> str:
    """The agent's refund tool: it files the refund for approval instead of issuing it."""
    r = httpx.post(f"{IMPRI}/v1/actions", headers=HEADERS, timeout=10, json={
        "kind": "refund.issue",
        # Slack shows the title and the kind: put what the approver decides on in the title.
        "title": f"Refund {amount} EUR on order {order_id}",
        "preview": {"format": "markdown", "body": f"**Reason:** {reason}"},
        "payload": {"order_id": order_id, "amount": amount},
        "idempotency_key": f"refund:{order_id}",  # a retried run gets the same card back
        "expires_in": 3600,
    })
    r.raise_for_status()
    return r.json()["id"]


def wait_for_decision(action_id: str, every: float = 5.0) -> dict:
    while True:
        action = httpx.get(f"{IMPRI}/v1/actions/{action_id}", headers=HEADERS, timeout=10).json()
        if action["status"] != "pending":
            return action
        time.sleep(every)


def issue_refund(order_id: str, amount: str) -> None:
    print(f"refunded {amount} EUR on order {order_id}")  # your payment provider's call


action_id = propose_refund("1042", "120.00", "Parcel lost, carrier confirmed")
print("card:", action_id, flush=True)
action = wait_for_decision(action_id)
if action["status"] == "approved":
    issue_refund(action["payload"]["order_id"], action["payload"]["amount"])
    httpx.post(f"{IMPRI}/v1/actions/{action_id}/result", headers=HEADERS, timeout=10,
               json={"status": "executed"})
else:
    print("no refund, the card is", action["status"])  # rejected, expired, or already executed
```

- **The title is what Slack shows.** Put the facts the approver decides on (amount, order) in it, up to 500 characters on one line. The reason sits in the preview, one tap away behind Review in Impri.
- **Issue what the card holds.** The amounts come from `action["payload"]`, the copy a person approved, not from the agent's memory of what it asked for.
- **A rerun can't refund twice.** With the same `idempotency_key` Impri returns the existing card. Run again after the refund, the script got the `executed` card back, sent no new Slack message and refunded nothing.

---

## What happened in a test run

We ran this script on 2026-12-11 against a local Impri server built from the current code, with Slack's API answered by a local stub and the clicks signed with the channel's signing secret the way Slack signs them:

| Step | Result |
|---|---|
| Card filed | one Slack message: "Action Pending: Refund 120.00 EUR on order 1042", Kind `refund.issue`, a Review in Impri link, ✅ Approve and ❌ Reject |
| Click from a member not on the list | answered in 28 ms with "⛔ Not authorized to approve in this project", visible only to them; the card stayed `pending` |
| Click from the approver | message replaced with "✅ Approved by @alice"; decision `channel: slack`; audit log actor "alice (Slack)" |
| Polling every 5 s | the refund ran 4.6 s after the click, then the script reported `executed` |
| `callback_url` instead of polling | the decision reached the receiver 4.3 s, 30.9 s and 19.2 s after the click in three runs; the deliveries landed about 60 s apart |

What a second click, a stale request or a click after expiry does is measured in [Slack approve buttons vs an approval inbox](approval-inbox-vs-slack-buttons.md).

---

## Webhook or polling?

A `callback_url` doesn't fire at the click. Impri queues the delivery and sends it on the server's 60-second tick, so it lands anywhere up to a minute later; a card decided before its creation delivery went out arrived twice, both copies saying `approved`. Polling every 5 seconds sees a decision within about 5 seconds (one interval plus a request), whatever the tick does.

Use the webhook when nothing of the agent runs while it waits (a serverless function, a queue worker) and a minute doesn't matter. Poll when someone is waiting on the other end. Either way, make the code that acts safe to run twice, as the [webhooks](webhooks.md) page explains.

---

## When Slack is the wrong place

- **The approver should change the draft.** The buttons approve the card as filed. Editing happens on the inbox card for fields the agent marks `editable`, and the edited version comes back in `decision.final_preview`.
- **The action carries secrets or personal data.** The title goes to Slack. Keep it to what the channel may see; the rest stays on the card.
- **You gate messages the agent posts to Slack.** That's a different problem: see [Approve Slack messages from an AI agent](approve-slack-messages-from-an-ai-agent.md).
- **Nobody watches the channel.** Telegram, Discord, ntfy, email and web push are in [notifications](notifications.md); Telegram and Discord have the same approval mode.

---

## Next step

[Start free on the cloud](https://app.impri.dev/?signup=1), connect Slack with **Add to Slack** (you become its first approver), or [self-host Impri](quickstart.md) and follow the [Slack approval guide](slack-approval.md). Then run the refund script with your key and approve its first card from the channel. The pattern behind it is in [How to Add Human Approval to an AI Agent](how-to-add-human-approval-to-an-ai-agent.md).
