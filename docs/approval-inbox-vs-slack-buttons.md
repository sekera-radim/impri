# Slack Approve Buttons vs an Approval Inbox for AI Agents

A Slack button only delivers a click. Who may approve, the first click winning, expiry and the audit trail live in the code behind it: yours, or an inbox's.

---

## What a Slack button gives you

When someone presses Approve, Slack posts a `block_actions` payload to your app's Request URL with the button's `value` and the clicker's `user.id`. Everything else is the receiver's job, and Slack's own docs set the rules it has to follow:

1. **Verify the request.** `X-Slack-Signature` is an HMAC-SHA256 over `v0:<timestamp>:<raw body>` with your signing secret. Refuse timestamps more than five minutes off, or a captured click can be replayed.
2. **Answer within 3 seconds.** Reply HTTP 200 in time, or the person who clicked sees an error.
3. **Check who clicked.** Slack tells you who pressed the button. Whether that person may approve is your decision.
4. **Let the first click win.** Two reviewers can press Approve and Reject in the same second.
5. **Refuse stale cards.** Slack's docs give buttons in a posted message no expiry: last week's button still sends a payload.
6. **Show the outcome.** Replace the message through `response_url`, which works up to 5 times within 30 minutes.
7. **Keep the record.** Who decided, when and what, readable by the agent before it acts.

Letting the reviewer edit the draft adds a modal: `views.open` with a `trigger_id` that expires after three seconds, and a submit handler.

## The same flow with Impri's Slack channel

Impri runs that receiver. Your agent creates a card over REST, Impri posts it to Slack with Approve and Reject, and the click is checked and recorded against the card.

On the cloud: **Notifications → Add channel → Slack → Add to Slack**. The person who connects Slack can approve right away; add your other approvers' Slack member IDs to the channel, because a click from anyone not on the list is refused. Self-hosted, you create your own Slack app ([manual setup](slack-approval.md)) and the channel:

```bash
curl -s -X POST "$IMPRI_URL/v1/notification-channels" \
  -H "Authorization: Bearer $IMPRI_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "approvals",
    "type": "slack",
    "config": {
      "approval_mode": true,
      "bot_token": "'"$SLACK_BOT_TOKEN"'",
      "channel_id": "'"$SLACK_CHANNEL_ID"'",
      "signing_secret": "'"$SLACK_SIGNING_SECRET"'",
      "allowed_approver_slack_user_ids": ["U0ALICE01", "U0BOB0001"]
    }
  }'
```

Then point the app's Interactivity Request URL at `$IMPRI_URL/v1/integrations/slack/interactions/<channel id>`. Slack has to reach that address, so it must be public.

The agent proposes the action:

```bash
curl -s -X POST "$IMPRI_URL/v1/actions" \
  -H "Authorization: Bearer $IMPRI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "kind": "email.send",
    "title": "Send renewal email to acme.example",
    "preview": { "format": "plain", "body": "Hi Dana, your plan renews on 1 January." },
    "editable": ["preview.body"],
    "expires_in": 3600
  }'
```

Slack shows "Action Pending: Send renewal email to acme.example", the kind, and ✅ Approve / ❌ Reject. After a click, `GET /v1/actions/<id>` returns `status: "approved"`, `decision.channel: "slack"` and `decision.final_preview`, and the audit log names the approver ("alice (Slack)"). Impri never performs the action itself: your agent sends the email after it reads `approved` (the wrapper is in [how to add human approval to an AI agent](how-to-add-human-approval-to-an-ai-agent.md)).

## Measured: what each click does

We ran these clicks on 30 November 2026 against a local Impri server (commit f961c32), with Slack's API replaced by a local stub and each click signed the way Slack signs it.

| Click | Result |
|---|---|
| Allowed approver presses Approve | 200 in 3 ms, card `approved`, message replaced with "✅ Approved by @alice" |
| A second approver presses Reject afterwards | Card stays `approved`; only they see "Already decided: approved" |
| Approve and Reject sent at the same moment | One decision stored; the other clicker sees "Already decided" |
| Channel member not on the allow-list | Card stays `pending`; they see "⛔ Not authorized to approve in this project" |
| Unsigned, wrong secret, or body changed after signing | 403, nothing recorded |
| Correctly signed click replayed 6 minutes later | 403 |
| Approved in the inbox with an edit, then clicked in Slack | "Already decided: approved"; the agent gets the edited text |
| Clicked after the card expired | "Already decided: expired" |
| Three cards within two seconds | Three messages, each with its own buttons |

## What Slack buttons don't do, even with Impri

- **The draft isn't in Slack.** The message carries the title, the kind and a Review in Impri link to the card, not the body. A reviewer who wants to read or change the email opens the card; a Slack click approves the text as proposed. How an agent waits for that click, and how other tools' Slack approvals compare, is in [Approve AI agent actions from Slack](approve-ai-agent-actions-from-slack.md).
- **Inbox decisions don't update Slack.** The buttons stay until someone clicks and is told it's decided.
- **Expiry runs once a minute.** A sweep marks cards past `expires_at` as expired. In our run a click 30 seconds after `expires_at` still approved the card, so don't count on second-level precision.

## When DIY buttons are enough

One approver, a few actions a day, and nobody will ask later who approved what: a button and a verified handler is an afternoon's work. With several approvers, drafts that need edits, or an auditor asking questions, you end up rebuilding the list at the top of this page.

## Next step

[Start free on the cloud](https://app.impri.dev/?signup=1) and connect Slack with Add to Slack, or [self-host Impri](quickstart.md) and follow the [Slack app setup](slack-approval.md). Add your approvers' Slack user IDs, have your agent create one card, and press Approve in the channel.
