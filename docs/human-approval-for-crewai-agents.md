# CrewAI Human-in-the-Loop with an Approval Inbox

CrewAI pauses a Flow for a person with `@human_feedback`. Give it a provider that sends the step to Impri, then resume the saved flow once someone decides.

---

## How CrewAI stops for a human

The pause that fits an approval inbox is `@human_feedback` with your own provider: the provider raises `HumanFeedbackPending`, `kickoff()` returns, CrewAI saves the flow to SQLite, and `Flow.from_pending(flow_id).resume("approved")` carries on later, in any process. CrewAI has three ways to stop for a person, and they differ in what they stop and where they wait:

| Option | What it stops | Where it waits |
|---|---|---|
| `Task(human_input=True)` | Nothing the agent did: its tools have already run, a person reviews the final answer | `input()` on the console, by default |
| `@human_feedback` on a Flow method, default provider | The next Flow step | `input()` on the console |
| `@human_feedback` with a provider that raises `HumanFeedbackPending` | The next Flow step | Nowhere in memory: the paused flow is a row in a database until something resumes it |

Only the third survives a reviewer who answers from a phone an hour later, after your worker restarted. [CrewAI's human feedback docs](https://docs.crewai.com/en/learn/human-feedback-in-flows) show that provider with a Slack placeholder. Below, the pause becomes an Impri card with an editable draft, and the flow resumes when the card is decided. CrewAI's docs say `@human_feedback` needs 1.8.0 or later; we ran 1.15.47.

When the side effect is a tool that an agent calls in the middle of a task, a pause between Flow steps can't reach it: gate the tool instead (last section).

## The flow and the provider

Requirements: `pip install crewai httpx`, an Impri API key in `IMPRI_API_KEY`.

```python
import os
import sqlite3

import httpx
from pydantic import BaseModel
from crewai.flow import (Flow, HumanFeedbackPending, HumanFeedbackProvider,
                         human_feedback, listen, start)
from crewai.flow.persistence import SQLiteFlowPersistence

from drafting import write_draft  # your crew or LLM call; returns the email text
from mailer import send_email  # your email provider; returns a message id

impri = httpx.Client(
    base_url=os.environ.get("IMPRI_URL", "https://api.impri.dev"),
    headers={"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"},
    timeout=10,
)
# One absolute path for kickoff and resume: the default depends on the working directory.
FLOWS = SQLiteFlowPersistence(os.environ.get("FLOWS_DB", "/var/lib/outreach/flows.db"))
claims = sqlite3.connect(os.environ.get("CLAIMS_DB", "/var/lib/outreach/claims.db"),
                         isolation_level=None, timeout=10)
claims.execute("CREATE TABLE IF NOT EXISTS resumed (action_id TEXT PRIMARY KEY)")


class ImpriProvider(HumanFeedbackProvider):
    """Sends the step's output to Impri instead of asking on the console."""

    def request_feedback(self, context, flow):
        r = impri.post("/v1/actions", json={
            "kind": "email.send",
            "title": f"Email to {flow.state.to}: {flow.state.subject}",
            "preview": {"format": "plain", "body": str(context.method_output)},
            "editable": ["preview.body"],
            "payload": {"crewai_flow_id": context.flow_id},
            "idempotency_key": f"crewai-{context.flow_id}-{context.method_name}",
            "expires_in": 86400,
        })
        r.raise_for_status()
        flow.state.impri_action_id = r.json()["id"]  # saved with the paused state
        raise HumanFeedbackPending(context=context,
                                   callback_info={"impri_action_id": r.json()["id"]})


class OutreachState(BaseModel):
    to: str = ""
    subject: str = ""
    body: str = ""
    impri_action_id: str = ""


class OutreachFlow(Flow[OutreachState]):
    @start()
    @human_feedback(
        message="Send this email?",
        emit=["approved", "rejected"],
        default_outcome="rejected",
        provider=ImpriProvider(),
    )
    def draft(self):
        self.state.body = write_draft(self.state.to, self.state.subject)
        return self.state.body

    @listen("approved")
    def send(self):
        message_id = send_email(self.state.to, self.state.subject, self.state.body)
        impri.post(f"/v1/actions/{self.state.impri_action_id}/result",
                   json={"status": "executed", "detail": f"message {message_id}"})
        return f"sent {message_id}"

    @listen("rejected")
    def stop(self):
        return "not sent"
```

`kickoff()` doesn't raise: it returns the `HumanFeedbackPending` the provider raised, after CrewAI saved the flow state and the pause (tables `flow_states` and `pending_feedback` in `flows.db`). Whatever the provider sets on `flow.state` is saved too, which is how `send()` knows the card's id after a restart.

The card's `preview.body` is the email the customer will get, and `editable: ["preview.body"]` lets the reviewer rewrite it before approving. `payload.crewai_flow_id` takes the resume from the card back to the flow, and the `idempotency_key` makes a repeated provider call for the same pause return the same card instead of a second one.

## Resume when the card is decided

```python
def kickoff(to: str, subject: str) -> str:
    result = OutreachFlow(persistence=FLOWS).kickoff(inputs={"to": to, "subject": subject})
    if isinstance(result, HumanFeedbackPending):
        return result.callback_info["impri_action_id"]  # waiting for a person
    return result


def resume(action_id: str):
    action = impri.get(f"/v1/actions/{action_id}").json()
    if action["status"] not in ("approved", "rejected", "expired"):
        return None  # still pending, or already executed
    try:  # resume once: a webhook retry or a second worker stops here
        claims.execute("INSERT INTO resumed VALUES (?)", (action_id,))
    except sqlite3.IntegrityError:
        return None
    flow = OutreachFlow.from_pending(action["payload"]["crewai_flow_id"], FLOWS)
    if action["status"] == "approved":
        flow.state.body = action["decision"]["final_preview"]["body"]
        return flow.resume("approved")
    return flow.resume("rejected")  # rejected, or expired with nobody deciding
```

Call `resume(action_id)` from a webhook handler or a cron. If you set a `callback_url` on the card, Impri posts the `action_id` when it is decided or expires, and once at creation while it is still pending, which `resume()` ignores. See [Webhooks](webhooks.md) for the signature check.

What this code relies on:

- **The verdict comes from `GET /v1/actions/:id`**: `status`, and the reviewer's text in `decision.final_preview.body`. The webhook only says when to look.
- **Resume with the exact outcome string.** `"approved"` and `"rejected"` match `emit` exactly (case-sensitive, after trimming), so CrewAI routes them without a model. Any other text goes to an LLM to classify; with none configured we got `HumanFeedbackCollapseError`.
- **Set `default_outcome="rejected"`.** An empty `resume("")` takes `default_outcome`, and without one it takes the first `emit` option. In our run, a flow without `default_outcome` sent the email on an empty resume.
- **Give both sides the same persistence.** CrewAI's default database is `flow_states.db` in a per-user data directory named after the current working directory (`~/.local/share/<dir>/` on Linux). A resume started from another directory got `ValueError: No pending feedback found`.
- **Resume once.** `from_pending()` doesn't claim the paused flow: two resumes running at the same time on one approved card both sent the email. The `INSERT` into `resumed` lets only one through. After a finished resume CrewAI deletes the pending row, so a later `from_pending()` raises `ValueError`. A crash after the claim leaves the flow paused in CrewAI: delete that `action_id` from `resumed` to retry.
- **An expired card has no decision.** Resume it as rejected so the flow ends instead of staying paused.

## Inside a crew: gate the tool

An agent in a crew decides on its own when to call a tool, so the gate goes in the tool. It holds the agent's turn until someone decides:

```python
import os
import time

import httpx
from crewai.tools import BaseTool

from mailer import send_email  # your email provider; returns a message id

impri = httpx.Client(
    base_url=os.environ.get("IMPRI_URL", "https://api.impri.dev"),
    headers={"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"},
    timeout=10,
)


class ApprovedEmailTool(BaseTool):
    name: str = "send_email"
    description: str = "Send an email. A person approves the text in Impri before it goes out."

    def _run(self, to: str, subject: str, body: str) -> str:
        action = impri.post("/v1/actions", json={
            "kind": "email.send",
            "title": f"Email to {to}: {subject}",
            "preview": {"format": "plain", "body": body},
            "editable": ["preview.body"],
            "expires_in": 3600,  # the agent waits at most an hour
        }).raise_for_status().json()

        while action["status"] == "pending":  # holds this agent's turn
            time.sleep(10)
            action = impri.get(f"/v1/actions/{action['id']}").raise_for_status().json()

        if action["status"] != "approved":
            return f"Not sent: the reviewer {action['status']} this email. Do not resend it."
        message_id = send_email(to, subject, action["decision"]["final_preview"]["body"])
        impri.post(f"/v1/actions/{action['id']}/result",
                   json={"status": "executed", "detail": f"message {message_id}"})
        return f"Sent to {to} (message {message_id})."
```

Give `ApprovedEmailTool()` to the agent in place of a raw sender. Three things we saw running it in a crew:

- **The return value is what the agent reads.** After a rejection it got `Not sent: the reviewer rejected this email. Do not resend it.`, so write that sentence as an instruction.
- **CrewAI blocks a repeat in the same run.** When our scripted model called `send_email` a second time with the same input, CrewAI answered `I tried reusing the same input, I must stop using this action input.` without running the tool: no second card. A changed body is a new call and a new card.
- **The wait lives in the process.** If the worker restarts, the crew is gone and the card stays in the inbox. Keep `expires_in` close to how long you can hold a crew; for longer waits, move the step into a Flow with `@human_feedback` as above.

## What we ran

On 2026-12-02, with crewai 1.15.47 and httpx 0.28 against a local Impri server built from the repository. No LLM API key: `write_draft` returned a fixed email, the crew used a scripted `BaseLLM` that calls `send_email`, and every flow step (kickoff, each resume) ran in its own process.

| Scenario | What happened | Emails sent | Card |
|---|---|---|---|
| Flow, approved with an edited body | `send` ran with the reviewer's text | 1 | `executed` |
| Flow, `resume()` before any decision | returned `None`, the flow stayed paused | 0 | `pending` |
| Flow, `resume()` again after the send | returned `None` | no second | `executed` |
| Flow, rejected | `stop` ran | 0 | `rejected` |
| Flow, expired (expiry forced on the test server) | `stop` ran | 0 | `expired` |
| Flow, three resumes at once on an approved card | one sent, two returned `None` (two parallel resumes without the claim: two emails) | 1 | `executed` |
| Crew, approved with an edited body | the agent read `Sent to dana@example.com (message …)` | 1 | `executed` |
| Crew, rejected | the agent read `Not sent: the reviewer rejected this email. Do not resend it.` | 0 | `rejected` |

Impri makes sure a person approved this email, in the exact text your code then sends. It doesn't run the flow or send anything itself: CrewAI runs the steps, your code sends, and the gate only holds if nothing else in the flow or crew can send mail.

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key and run `kickoff()` on a test address: the card appears in your inbox. To keep everything on your own machine, follow [Self-hosting](self-hosting.md) and set `IMPRI_URL=http://localhost:8484`. The same pattern for other frameworks: [Pydantic AI](human-in-the-loop-pydantic-ai.md), [LlamaIndex](human-in-the-loop-llamaindex-agents.md), [Claude Agent SDK](human-approval-claude-agent-sdk.md).
