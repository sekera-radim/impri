# LangChain Human-in-the-Loop With an Approval Inbox

LangChain's HumanInTheLoopMiddleware pauses a tool call. Impri shows the call to a person who approves, edits or rejects it, and any process resumes the agent.

---

## What the middleware does, and what it leaves to you

In LangChain 1.x you add `HumanInTheLoopMiddleware` to `create_agent` and list the tools that need a person. When the model calls one, the run stops **before the tool executes** and the checkpointer saves the thread. LangChain's [human-in-the-loop docs](https://docs.langchain.com/oss/python/langchain/human-in-the-loop) recommend `interrupt_mode="per_call"` (langchain 1.4.6 or later): "Use per-call mode for new agents. LangChain plans to make it the default in the next major release." Each gated call then raises its own interrupt whose value is `{"type": "tool_approval", "tool_call_id", "name", "args", "description"}`, and you resume it with `Command(resume={interrupt.id: decision})`.

A decision is `approve`, `edit` (new arguments), `reject` (a message for the model) or `respond`. Use `reject` to deny a side effect. The docs warn that a `respond` message "is treated as a successful tool result".

The middleware stops there. Who sees the paused call, who decided, what happens when nobody answers and which process resumes the thread are yours to build.

## What happened to Agent Inbox

LangChain's answer to "where does the reviewer see it" used to be [Agent Inbox](https://github.com/langchain-ai/agent-inbox), a Next.js app that reads interrupts from a LangGraph deployment with a LangSmith API key. On 2026-12-15 its GitHub repository is archived; the last commit is from 2026-09-18. It reads its own `HumanInterrupt` schema (`action_request`, plus `allow_accept`, `allow_edit`, `allow_respond`, `allow_ignore`), not the `tool_approval` value above. LangGraph 1.x marks those types deprecated and points to `langchain.agents.interrupt`.

If your agent runs outside a LangGraph deployment, or you want the decision on a phone with an audit trail, the bridge below turns each paused call into an Impri card.

## The agent

```python
# agent.py
import json
import os
import sqlite3

from langchain.agents import create_agent
from langchain.agents.middleware import HumanInTheLoopMiddleware
from langchain.tools import tool
from langgraph.checkpoint.sqlite import SqliteSaver


def deliver(to: str, subject: str, body: str) -> str:
    # Stand-in for your mail provider's API call.
    with open("outbox.jsonl", "a") as f:
        f.write(json.dumps({"to": to, "subject": subject, "body": body}) + "\n")
    return "msg-local"


@tool
def send_email(to: str, subject: str, body: str) -> str:
    """Send an email to a customer."""
    return f"Sent {deliver(to, subject, body)} to {to}"


def build_agent(db_path: str = "checkpoints.db"):
    return create_agent(
        model=os.environ.get("AGENT_MODEL", "anthropic:claude-sonnet-5-5"),
        tools=[send_email],
        middleware=[
            HumanInTheLoopMiddleware(
                interrupt_on={"send_email": {"allowed_decisions": ["approve", "edit", "reject"]}},
                interrupt_mode="per_call",
            )
        ],
        # Not InMemorySaver: the resume runs in another process, maybe a day later.
        checkpointer=SqliteSaver(sqlite3.connect(db_path, check_same_thread=False)),
    )
```

`SqliteSaver` comes from `pip install langgraph-checkpoint-sqlite`. Across several machines, use a shared checkpointer such as the Postgres one.

## The bridge: one card per paused call

```python
# approvals.py
import os
import sqlite3
import sys
import uuid

import httpx
from langgraph.types import Command

from agent import build_agent

impri = httpx.Client(
    base_url=os.environ.get("IMPRI_BASE_URL", "https://api.impri.dev"),
    headers={"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"},
    timeout=10,
)
agent = build_agent()
claims = sqlite3.connect("claims.db", isolation_level=None)
claims.execute("CREATE TABLE IF NOT EXISTS resumed (action_id TEXT PRIMARY KEY)")


def open_cards(thread_id, interrupts):
    for intr in interrupts:
        call = intr.value  # {"type": "tool_approval", "tool_call_id", "name", "args", "description"}
        if not isinstance(call, dict) or call.get("type") != "tool_approval":
            continue
        args = call["args"]
        r = impri.post("/v1/actions", json={
            "kind": "email.send",
            "title": f"Email to {args['to']}: {args['subject']}",
            "preview": {"format": "plain", "body": args["body"]},
            "payload": {"thread_id": thread_id, "interrupt_id": intr.id,
                        "tool": call["name"], "args": args},
            "editable": ["payload.args.subject", "payload.args.body"],
            "idempotency_key": f"{thread_id}:{call['tool_call_id']}",
            "expires_in": 24 * 3600,
        })
        r.raise_for_status()
        if r.status_code == 201:  # 200 = this pause already has a card
            print("card", r.json()["id"], r.json()["inbox_url"])


def start(request: str) -> str:
    thread_id = str(uuid.uuid4())
    config = {"configurable": {"thread_id": thread_id}}
    result = agent.invoke({"messages": [{"role": "user", "content": request}]},
                          config, version="v2")
    open_cards(thread_id, result.interrupts)
    return thread_id


def wake(action_id: str) -> None:
    r = impri.get(f"/v1/actions/{action_id}")
    r.raise_for_status()
    card = r.json()
    if card["status"] not in ("approved", "rejected", "expired"):
        return  # still pending, or already reported
    if claims.execute("INSERT OR IGNORE INTO resumed VALUES (?)", (action_id,)).rowcount == 0:
        return  # another process resumed this card
    p = card["payload"]
    config = {"configurable": {"thread_id": p["thread_id"]}}
    waiting = {i.id: i.value for i in agent.get_state(config).interrupts}
    proposed = waiting.get(p["interrupt_id"])
    if proposed is None:
        return  # this pause was already answered
    if card["status"] != "approved":
        why = "A reviewer rejected it" if card["status"] == "rejected" else "Nobody decided in time"
        decision = {"type": "reject", "message": f"{why} in Impri. Do not retry it."}
    elif p["args"] == proposed["args"]:
        decision = {"type": "approve"}
    else:
        decision = {"type": "edit", "edited_action": {"name": p["tool"], "args": p["args"]}}
    result = agent.invoke(Command(resume={p["interrupt_id"]: decision}), config, version="v2")
    if card["status"] == "approved":
        sent = [m for m in result.value["messages"]
                if getattr(m, "tool_call_id", None) == proposed["tool_call_id"]]
        failed = not sent or sent[-1].status == "error"
        impri.post(f"/v1/actions/{action_id}/result",
                   json={"status": "execute_failed" if failed else "executed",
                         "detail": str(sent[-1].content)[:500] if sent else "no tool result"})
    open_cards(p["thread_id"], result.interrupts)  # the agent may pause again


if __name__ == "__main__":
    if sys.argv[1] == "start":
        print("thread", start(sys.argv[2]))
    else:
        wake(sys.argv[2])
```

`python approvals.py start "..."` runs the agent until it pauses and opens a card per paused call. `python approvals.py wake <action_id>` resumes one card. Run it for the cards you opened: from a cron job that keeps their ids (a decided card no longer shows in the `pending` list), or from a [webhook](webhooks.md) receiver. For webhooks, add `callback_url` to the `POST`, check the signature and pass the delivery's `action_id` to `wake()`. Deliveries go out on a 60-second tick.

The reviewer can change the subject and body on the card. When the approved arguments differ from the proposed ones, the bridge sends `edit`, and the middleware tells the model that a person replaced the call. A rejected or expired card becomes `reject`, so the email is never sent.

When the model calls two gated tools in one turn, you get two cards. After the first resume, `result.interrupts` still lists the call that waits, and the idempotency key turns the repeated `POST` into a `200` with the existing card. The model isn't called again until both calls have an answer.

## Two wakes at once send the email twice

A webhook retry and a cron pass can wake the same card at the same moment. Without the `claims` table, we resumed one interrupt from two processes at once six times. Each time, both calls returned normally and the email went out twice. With the claim, three parallel wakes sent it once. A resume of a finished thread does nothing and raises no error. So the claim, not LangGraph, stops the second send. Across machines, put that table in your shared database.

The claim is written before the resume. If the process dies between the two, the card stays approved and nothing is sent: check the thread with `agent.get_state()` and resume it by hand.

## What we ran

On 2026-12-15, with langchain 1.7.0, langgraph 1.3.3, langgraph-checkpoint-sqlite 3.2.0, a scripted chat model and a local Impri server, we ran the two files above unmodified. Every `wake` ran in a new process. Approved: one email. Approved with an edited body: one email with the edited body. Rejected: no email, and the model got the rejection message. Two calls in one turn: two cards, two emails after both decisions. Three parallel wakes: one email. Six paused calls opened six cards, none twice.

## What Impri doesn't do here

Impri doesn't run your tool, hold the agent's state or resume the thread. The checkpointer keeps the paused run and `wake()` resumes it. Impri holds the pending call, shows it in the inbox and on the reviewer's phone, records who decided and when, and expires it after `expires_in`. The result you report sits next to the decision in the [audit log](audit-log.md). For the same pattern in a Deep Agents project, see [Deep Agents human-in-the-loop](human-in-the-loop-langchain-deep-agents.md). For a hand-built graph, see [LangGraph checkpoints](human-in-the-loop-langgraph.md).

## Next step

[Create a free Impri Cloud account](https://app.impri.dev/?signup=1), put the API key in `IMPRI_API_KEY` and run `python approvals.py start "Email the customer about their refund"`: the paused call shows up as a card in the inbox. Prefer your own infrastructure? [Self-host Impri](self-hosting.md) and set `IMPRI_BASE_URL`. For the same pause in Agno, where `continue_run()` picks the run up again from a signed webhook, see [Agno human-in-the-loop with an approval inbox](human-approval-agno-agents.md).
