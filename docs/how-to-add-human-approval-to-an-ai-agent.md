# How to Add Human Approval to an AI Agent

To add human approval to an AI agent, have it propose each risky action to an inbox, wait for a person's decision, and run the tool only if it was approved.

The agent never holds the power to say yes. It gets a key that can propose and read the decision but not make it, and the code that sends the email, moves the money or merges the branch sits behind one `if approved`. Below: the whole flow in four shell blocks, the same flow over MCP, and what each safeguard did when we broke it on purpose.

---

## The four steps over REST

Any language and any machine the agent runs on works: a server, a CI job, a laptop, an AI PC. The agent only needs HTTP access to the inbox.

```bash
IMPRI_URL=https://api.impri.dev   # self-hosted: http://localhost:8484
```

**1. Give the agent a key that cannot decide.** Once, with your admin key:

```bash
curl -s -X POST "$IMPRI_URL/v1/keys" \
  -H "Authorization: Bearer $IMPRI_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "outreach-agent", "scopes": ["propose"]}' | jq -r .key
```

A `propose` key can create actions, read them and report results. The decision endpoints answer it with `403` and `Scope "actions" required: a "propose" key cannot decide actions`, so an agent that reads its own environment still can't approve its own request. An `actions` key can approve cards ([API keys](api-keys.md)): keep those for people and tools that decide.

**2. Propose the action.** Put the printed key in the agent's environment as `IMPRI_AGENT_KEY`; the agent then runs:

```bash
ACTION_ID=$(curl -s -X POST "$IMPRI_URL/v1/actions" \
  -H "Authorization: Bearer $IMPRI_AGENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "kind": "email.send",
    "title": "Outreach: Acme Corp partnership proposal",
    "preview": {"format": "markdown", "body": "Hi Sarah,\n\nYour talk on distributed tracing..."},
    "payload": {"to": "sarah@acme.example"},
    "editable": ["preview.body"],
    "expires_in": 86400,
    "idempotency_key": "outreach/acme/2026-12-23"
  }' | jq -r .id)
```

`preview` is what the reviewer reads, `payload` is what your executor uses, and `editable` lets the reviewer rewrite the body before approving. The `idempotency_key` makes a retry safe: the same key returns the same card instead of opening a second one.

**3. Wait for the decision.**

```bash
while :; do
  ACTION=$(curl -s "$IMPRI_URL/v1/actions/$ACTION_ID" -H "Authorization: Bearer $IMPRI_AGENT_KEY")
  STATUS=$(echo "$ACTION" | jq -r .status)
  [ "$STATUS" != "pending" ] && break
  sleep 10
done
```

Polling suits a script. A long-running service can send `callback_url` with the action and get a signed [webhook](webhooks.md) instead.

**4. Act only on approval, then report.**

```bash
if [ "$STATUS" = "approved" ]; then
  BODY=$(echo "$ACTION" | jq -r .decision.final_preview.body)
  if send_email "$BODY"; then RESULT=executed; else RESULT=execute_failed; fi
  curl -s -X POST "$IMPRI_URL/v1/actions/$ACTION_ID/result" \
    -H "Authorization: Bearer $IMPRI_AGENT_KEY" \
    -H "Content-Type: application/json" \
    -d "{\"status\": \"$RESULT\"}" > /dev/null
fi
```

`decision.final_preview` holds the text as the reviewer approved it, edits included, so send that and not your original draft. A rejected or expired action never reaches `send_email`. The report closes the card as `executed` or `execute_failed` and adds the outcome to the [audit log](audit-log.md).

---

## What each safeguard did when we broke it

We ran the four blocks above against a local Impri server built from the repository on 2026-12-23, then did the wrong thing on purpose:

| What went wrong | What happened |
|---|---|
| The agent called the decision endpoint with its `propose` key | `403`, the card stayed pending |
| The agent crashed and sent the same request again | `200` with the same card id, no second card |
| The retry carried a changed body under the old key | `200`, the same card, plus `"request_changed": true`: a changed action needs a new key |
| The agent reported a result before anyone decided | `409`, `expected "approved"` |
| Someone decided a card that was already approved | `409`, `Action is already in state "approved"` |
| The agent reported the result twice | `409` the second time |
| Nobody answered in time | the card turned `expired` at the next once-a-minute sweep; approving it then gave `409` |
| The reviewer edited the body | the agent sent the edited text, and `decision.diff` showed the change |
| The send failed | the agent reported `execute_failed`, and the card says so |

Two of those are on you: give every retry the same `idempotency_key`, and let only `approved` reach the side effect.

---

## The same flow over MCP

For agents in Claude Code, Claude Desktop or another MCP client, the [Impri MCP approval server](mcp-approval-server-for-ai-agents.md) turns the calls into tools. Give it the `propose` key:

```json
{
  "mcpServers": {
    "impri": {
      "command": "npx",
      "args": ["@impri/mcp"],
      "env": {
        "IMPRI_API_KEY": "im_your_propose_key",
        "IMPRI_BASE_URL": "https://api.impri.dev"
      }
    }
  }
}
```

Without `IMPRI_BASE_URL` the server talks to `http://localhost:8484`. The agent's side of the flow:

```
1. impri_push_action(kind="blog.publish", title="Draft: distributed tracing",
                     preview={format="markdown", body="..."},
                     expires_in=7200, editable=["preview.body"])
   → { action_id: "act_...", status: "pending", inbox_url: "..." }

2. impri_await_decision(action_id="act_...", timeout_s=3600)
   → { status: "approved", preview: { body: "..." }, edited_by_human: true, diff: "..." }

3. publish_post(preview.body)        # your own tool

4. impri_report_result(action_id="act_...", status="executed")
```

`impri_await_decision` checks every 5 seconds and waits 300 seconds unless you pass `timeout_s`. A rejection comes back as `status: "rejected"`; a timeout or an expired card comes back as an error.

---

## Why a prompt instruction is not a gate

"Ask the user before sending" in a system prompt relies on the model choosing to stop, and leaves no record. The flow above makes execution depend on data: the API has to return `approved` before the send line runs. That is the [propose → approve → execute pattern](the-propose-approve-execute-pattern.md).

That holds only while the approved path is the agent's **only** path to the side effect. Over MCP the model can still call `publish_post` directly unless that tool refuses to run without an approved action. Wrap the tool so its executor needs the decision ([SDK integrations](integrations.md)); that wrapper is the real chokepoint. An agent holding the raw SMTP password or API token can go around Impri, which is a gate you confine the agent to, not a network filter.

---

## What Impri is, and what it isn't

Impri stores the proposed action, notifies a person (inbox, email, ntfy, web push, Slack, Discord, Telegram, a webhook) and holds the decision. It does not write the content, interpret the action or execute anything. Low-risk kinds can be approved automatically by the [rules engine](rules.md). Decision points, timeouts and escalation by use case are in [AI agent approval workflow](ai-agent-approval-workflow.md).

It is not a workflow engine (use n8n, Temporal or Inngest for branching and scheduling, with Impri as one step), not content moderation, and not agent-to-agent coordination. If your framework already pauses for approval, [human-in-the-loop tools for AI agents, compared](hitl-tools-for-llm-agents-compared.md) shows what LangGraph, the OpenAI Agents SDK, Microsoft Agent Framework, n8n and Temporal do and what they leave to you.

---

## Context the reviewer will want

| Field | What it does |
|---|---|
| `expires_in` | seconds the card stays open: 300 to 30 days, default 72 hours. Treat `expired` like `rejected` |
| `idempotent` | `false` shows "Not idempotent — retrying may duplicate this action" on the card |
| `undo` | up to 2,000 characters on how to roll the action back, shown before approval |
| `payload.untrusted` | `true` renders text from web pages, email or feeds as plain text ([prompt injection](prevent-prompt-injection-from-executing-actions.md)) |
| result `payload` | a receipt up to ~16 KB with the result report, returned as `result_payload` |

`POST /v1/actions` is limited to 60 requests a minute per key, so an agent stuck in a loop gets throttled instead of filling the inbox.

---

## Next step

Self-host: `docker compose up` in the [Impri repository](self-hosting.md), copy the admin key from the server log, set `IMPRI_URL=http://localhost:8484` and run the four blocks. Or [start free on Impri Cloud](https://app.impri.dev/?signup=1), create the `propose` key in step 1 and approve your first card from the inbox. The [quickstart](quickstart.md) covers both.
