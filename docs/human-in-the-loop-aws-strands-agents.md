# AWS Strands Human-in-the-Loop: Approve Tool Calls

Pause an AWS Strands agent with a native interrupt, let someone approve the tool call in an inbox, and resume the stored session from a signed webhook.

---

## How Strands pauses for a person

A Strands tool or hook calls `interrupt()`. The agent stops with `stop_reason == "interrupt"` and lists what it waits for in `result.interrupts`. You call the agent again with an `interruptResponse` for that interrupt's id, the tool runs again from its first line, and this time `interrupt()` returns your response. With a session manager, another process can give the answer hours later.

Strands offers several ways to ask ([interrupts](https://strandsagents.com/docs/user-guide/sdk/interrupts/index.md), [human in the loop](https://strandsagents.com/docs/user-guide/sdk/agents/interventions/human-in-the-loop/index.md), read 2026-12-25):

| Way | Where it fits |
|---|---|
| `HumanInTheLoop(ask="stdio")` | You sit at the terminal while the agent runs |
| `HumanInTheLoop(ask=callback)` | Your own UI answers while the agent call stays open |
| `HumanInTheLoop()` with no `ask` | Pauses every tool you don't allow, with a text prompt as the reason |
| `event.interrupt()` in a `BeforeToolCallEvent` hook | One gate in front of many tools ([our AgentCore example](human-approval-amazon-bedrock-agentcore.md)) |
| `tool_context.interrupt()` inside the tool (this page) | The tool looks up facts first, so the approver sees more than the model's arguments |

Strands stops and resumes the agent. Reaching an approver who isn't there, and keeping a record of who decided, is left to your code. That is the part Impri takes: a card per paused call, a notification, and a webhook when somebody decides.

---

## The tool: look up, interrupt, act only on an approved card

The example terminates EC2 instances. The card shows the instance's real name, type and launch time from AWS, next to the reason the model gave.

```python
# impri.py
import os

import httpx

http = httpx.Client(base_url=os.environ.get("IMPRI_URL", "https://api.impri.dev"), timeout=15,
                    headers={"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"})


def open_card(session_id: str, interrupt: dict) -> dict:
    """One card per interrupt. Opening it again returns the same card."""
    facts = interrupt["reason"]
    res = http.post("/v1/actions", json={
        "kind": "ec2.terminate",
        "title": f"Terminate {facts['instance_id']} ({facts['name']})",
        "preview": {"format": "plain", "body": "\n".join(f"{k}: {v}" for k, v in facts.items())},
        "payload": {"session_id": session_id, "interrupt_id": interrupt["id"],
                    "instance_id": facts["instance_id"]},
        "idempotency_key": f"strands/{session_id}/{interrupt['id']}",
        "callback_url": f"{os.environ['PUBLIC_URL']}/impri/webhook",
        "expires_in": 24 * 3600,
    })
    return res.raise_for_status().json()


def get_card(card_id: str) -> dict:
    return http.get(f"/v1/actions/{card_id}").raise_for_status().json()


def report(card_id: str, status: str, detail: str) -> None:
    res = http.post(f"/v1/actions/{card_id}/result", json={"status": status, "detail": detail})
    if res.status_code != 409:  # 409: an earlier try already recorded the result
        res.raise_for_status()
```

```python
# agent.py
import boto3
from botocore.exceptions import ClientError
from strands import Agent, ToolContext, tool
from strands.session import SnapshotSessionManager
from strands.storage import LocalFileStorage

from impri import get_card, open_card, report

ec2 = boto3.client("ec2")


@tool(context=True)
def terminate_instance(instance_id: str, reason: str, tool_context: ToolContext) -> str:
    """Terminate an EC2 instance. A person approves every call first.

    Args:
        instance_id: The instance to terminate.
        reason: Why it is no longer needed, shown to the approver.
    """
    # Everything above interrupt() runs again on resume, so only read here.
    try:
        found = ec2.describe_instances(InstanceIds=[instance_id])["Reservations"][0]["Instances"][0]
    except ClientError as err:
        return f"Not terminated: {err}"
    tags = {t["Key"]: t["Value"] for t in found.get("Tags", [])}
    card_id = tool_context.interrupt("impri", reason={
        "instance_id": instance_id, "name": tags.get("Name", "no Name tag"),
        "type": found["InstanceType"], "launched": found["LaunchTime"].isoformat(),
        "agent's reason": reason,
    })

    # Resumed. The answer only names a card; the decision is read from Impri.
    card = get_card(card_id)
    if card["payload"]["instance_id"] != instance_id:
        return "Not terminated: the card is for another instance"
    if card["status"] == "executed":  # an earlier resume finished the job, then crashed
        return f"Terminated {instance_id}"
    if card["status"] != "approved":
        return f"Not terminated: card {card['status']}"
    try:
        ec2.terminate_instances(InstanceIds=[instance_id])
    except ClientError as err:
        report(card_id, "execute_failed", str(err))
        return f"Not terminated: {err}"
    report(card_id, "executed", f"terminated {instance_id}")
    return f"Terminated {instance_id}"


def make_agent(session_id: str) -> Agent:
    return Agent(
        system_prompt="You clean up unused EC2 instances. Say which requests still wait for approval.",
        tools=[terminate_instance], callback_handler=None,
        session_manager=SnapshotSessionManager(session_id=session_id, storage=LocalFileStorage("./sessions")),
    )


def open_interrupts(agent: Agent) -> dict[str, dict]:
    """The interrupts this session still waits on, by id."""
    state = agent.take_snapshot(preset="session").data["interrupt_state"]
    return {k: v for k, v in state["interrupts"].items() if state["activated"] and v["response"] is None}


def step(agent: Agent, prompt) -> str:
    """Run until the agent answers or pauses, then open one card per pause."""
    if not (isinstance(prompt, str) and open_interrupts(agent)):  # a paused session takes no new text
        result = agent(prompt)
        if result.stop_reason != "interrupt":
            return str(result).strip()
    cards = [open_card(agent.session_id, i) for i in open_interrupts(agent).values()]
    return "Waiting for approval: " + ", ".join(c["id"] for c in cards)
```

The answer passed to `interrupt()` is only a card id. The tool reads the card from Impri and compares its instance id with its own argument, so a wrong or early answer can't terminate anything.

---

## One process asks, another resumes

```python
# ask.py
import sys

from agent import make_agent, step

# e.g. python ask.py cleanup-42 "Terminate i-0abc123, the load test is over"
print(step(make_agent(sys.argv[1]), sys.argv[2]))
```

```python
# webhook.py
import hashlib
import hmac
import json
import os
import threading
import time

from fastapi import FastAPI, Request, Response
from fastapi.concurrency import run_in_threadpool

from agent import make_agent, open_interrupts, step
from impri import get_card

app = FastAPI()
one_resume_at_a_time = threading.Lock()  # in this worker process


def valid_signature(body: bytes, headers) -> bool:
    """Impri signs `timestamp.nonce.body` with the project's webhook secret."""
    ts, nonce = headers.get("x-impri-timestamp", ""), headers.get("x-impri-nonce", "")
    if not ts.isdigit() or abs(time.time() - int(ts)) > 300:
        return False
    expected = "sha256=" + hmac.new(os.environ["IMPRI_WEBHOOK_SECRET"].encode(),
                                    f"{ts}.{nonce}.".encode() + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, headers.get("x-impri-signature", ""))


def resume(card_id: str) -> None:
    card = get_card(card_id)
    if card["kind"] != "ec2.terminate" or card["status"] == "pending":
        return  # not ours, or the delivery sent when the card was created
    session_id, interrupt_id = card["payload"]["session_id"], card["payload"]["interrupt_id"]
    with one_resume_at_a_time:
        agent = make_agent(session_id)  # restores the paused session from storage
        if interrupt_id not in open_interrupts(agent):
            return  # a repeated delivery: this pause was already answered
        answer = [{"interruptResponse": {"interruptId": interrupt_id, "response": card_id}}]
        print(f"{session_id}: {step(agent, answer)}", flush=True)  # tell the user here


@app.post("/impri/webhook")
async def webhook(request: Request) -> Response:
    body = await request.body()
    if not valid_signature(body, request.headers):
        return Response(status_code=401)
    # An exception here is a 500, and Impri tries again later.
    await run_in_threadpool(resume, json.loads(body)["action_id"])
    return Response(status_code=204)
```

Impri calls the webhook when the card is created and again when it is decided or expires, usually within a minute ([webhooks](webhooks.md)).

---

## What happened when we ran it

On 2026-12-25 we ran these four files with strands-agents 1.71.0, boto3 1.45.8 and Python 3.12 against a local Impri server. EC2 was a local [moto](https://github.com/getmoto/moto) server and a scripted model stood in for Bedrock; nothing ran on AWS.

| Case | Result |
|---|---|
| Approved in Impri | Impri's callback resumed the session in the webhook process: one terminate call, card `executed` |
| Rejected, or card expired | Instance still running; the model got "Not terminated: card rejected" or "card expired" |
| Two instances in one turn, one approved, one rejected | Two cards. After the first decision Strands ran that call and paused again for the other; the model answered once both were decided |
| New message while paused | Same card reported again. Without the check in `step()`, Strands raises `TypeError` |
| Session answered while the card was pending | "Not terminated: card pending". That pause is then used up: approving the card later did nothing. (`webhook.py` ignores pending cards; we forced this one) |
| Session answered with another instance's approved card | "Not terminated: the card is for another instance" |
| Instance doesn't exist | The model got the EC2 error and no card was opened |
| Termination protection on | Approved, EC2 refused, card `execute_failed` |
| Same callback twice at once, one worker | One terminate call |
| Same callback twice at once, two workers | Both resumed and both called terminate, in 3 of 3 tries |
| Worker killed right after the terminate call, callback sent again | The tool ran again: a second terminate call, card `executed` |
| Wrong secret, 10-minute-old timestamp, changed body | 401 |

---

## Before you rely on it

- **Make the action safe to repeat.** Two workers or a crash can run an approved call twice. Terminating an instance twice ends in the same state. For a payment, pass the card id as the payment API's idempotency key.
- **Use `SnapshotSessionManager`.** Strands has deprecated `FileSessionManager` and `S3SessionManager` and [will remove them in v2.0.0](https://strandsagents.com/docs/user-guide/sdk/agents/session-management/index.md). On more than one machine, swap `LocalFileStorage` for `S3Storage(bucket=...)`; we ran only local files.
- **Keep reads above `interrupt()` and writes below it.** Everything above it runs again on resume.
- **Close the side doors.** The gate holds only if this tool is the agent's one way to terminate an instance. A shell tool with the same AWS credentials goes around it.

Impri never calls AWS. It holds the card, notifies the approver, and records the decision and the result your tool reports.

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key with the `propose` scope, and copy the project's webhook secret (`GET /v1/project` with an admin key returns `webhook_secret`). Run `pip install strands-agents fastapi uvicorn httpx`, set `IMPRI_API_KEY`, `IMPRI_WEBHOOK_SECRET`, `PUBLIC_URL` and your AWS credentials, start `uvicorn webhook:app --port 8787`, and run `python ask.py cleanup-42 "Terminate i-0abc123, the load test is over"` with a test instance's id. The card appears in your inbox. To keep everything on your side, run Impri from [Self-hosting](self-hosting.md) and set `IMPRI_URL` to it. The same pause elsewhere: [Google ADK](human-approval-google-agent-development-kit.md), [LangGraph](human-in-the-loop-langgraph.md), or [any agent over REST or MCP](how-to-add-human-approval-to-an-ai-agent.md).
