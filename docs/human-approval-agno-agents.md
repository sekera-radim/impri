# Agno Human-in-the-Loop: Tool Approval in an Inbox

Mark an Agno tool requires_confirmation, open an Impri card when the run pauses, and confirm or reject the call with continue_run() from a signed webhook.

---

## What Agno pauses for, and who it asks

Agno pauses a run when the model calls a tool marked `requires_confirmation=True`: `agent.run()` returns with `is_paused` set and one requirement per paused call, and `continue_run()` carries your `confirm()` or `reject()` back. To let someone else approve, later and elsewhere, open an Impri card per paused call and continue the run from Impri's signed webhook.

Agno's [human-in-the-loop docs](https://docs.agno.com/hitl/overview) list these pauses (read 2026-12-21, agno 3.3.5):

| Pause | Where you set it | How it continues |
|---|---|---|
| Confirmation | `@tool(requires_confirmation=True)`, or `requires_confirmation_tools=[...]` on a toolkit | `requirement.confirm()` or `requirement.reject(note)`, then `continue_run()` |
| User input | `@tool(requires_user_input=True, user_input_fields=[...])` | fill each field's `value` in `requirement.user_input_schema`, then `continue_run()` |
| External execution | `@tool(external_execution=True)` | `requirement.set_external_execution_result(...)`, then `continue_run()` |
| Admin approval | `@approval` on the tool, `SqliteDb(..., approvals_table="approvals")` | an admin resolves the stored record with `db.update_approval(...)`, then `continue_run(run_id=..., session_id=...)` |

The docs' examples ask with `input()` in the same loop that got the pause. Two things matter once the approver is somewhere else. Continuing by `run_id` needs [the same database and session identity](https://docs.agno.com/hitl/overview). And a confirmation is not access control: the [approval page](https://docs.agno.com/hitl/approval) says "Your application must authorize who can resolve and continue runs", because any process that calls `continue_run()` with a confirmed requirement runs the tool. Agno's AgentOS can post Approve and Deny buttons [into Slack](https://docs.agno.com/agent-os/interfaces/slack/hitl). Impri is for the approver outside that thread: it notifies them (email, ntfy, web push, Slack, Discord, Telegram or your own webhook), lets them edit the amount, records the decision and the result, and its signed webhook continues the run in another process.

---

## The tool pays only for an approved card

The card's `idempotency_key` names the session, the run and the order. Impri answers a second `POST /v1/actions` with the same key by returning the first card, so the tool opens the card again to read the decision. Agno fills in `run_context` and leaves it out of the schema the model sees.

```python
# impri.py
import os
from urllib.parse import quote

import httpx

IMPRI_URL = os.environ.get("IMPRI_URL", "https://api.impri.dev")
HEADERS = {"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"}


def impri(path: str, body: dict | None = None) -> dict:
    """GET when there is no body, POST otherwise. Raises on any non-2xx."""
    if body is None:
        res = httpx.get(f"{IMPRI_URL}{path}", headers=HEADERS, timeout=15)
    else:
        res = httpx.post(f"{IMPRI_URL}{path}", headers=HEADERS, json=body, timeout=15)
    res.raise_for_status()
    return res.json()


def card_key(session_id: str, run_id: str, order_id: str) -> str:
    """agno/<session>/<run>/<order>, each part quoted so a "/" inside an id can't shift the others."""
    return "/".join(["agno", quote(session_id, safe=""), quote(run_id, safe=""), quote(order_id, safe="")])


def open_card(session_id: str, run_id: str, args: dict) -> dict:
    """One card per order in a paused run. Opening it again returns the same card."""
    dollars = f"{args['amount_cents'] / 100:.2f}"
    return impri("/v1/actions", {
        "kind": "refund.issue",
        "title": f"Refund ${dollars} on order {args['order_id']}",
        "preview": {"format": "markdown", "body": args["reason"]},
        "payload": {"order_id": args["order_id"], "amount": dollars},
        "editable": ["payload.amount"],
        "expires_in": 24 * 3600,
        "idempotency_key": card_key(session_id, run_id, args["order_id"]),
        "callback_url": f"{os.environ['PUBLIC_URL']}/impri/webhook",
    })


def report_result(card_id: str, status: str, detail: str) -> None:
    """A 409 means a result is already recorded: an earlier try got there first."""
    res = httpx.post(f"{IMPRI_URL}/v1/actions/{card_id}/result", headers=HEADERS,
                     json={"status": status, "detail": detail}, timeout=15)
    if res.status_code != 409:
        res.raise_for_status()
```

```python
# agent.py
import os
import re
from decimal import Decimal

import httpx
from agno.agent import Agent
from agno.db.sqlite import SqliteDb
from agno.models.openai import OpenAIChat
from agno.run import RunContext
from agno.tools import tool

from impri import open_card, report_result


@tool(requires_confirmation=True)
def issue_refund(order_id: str, amount_cents: int, reason: str, run_context: RunContext) -> str:
    """Refund all or part of an order. A person approves every refund first.

    Args:
        order_id: The order to refund.
        amount_cents: The amount to refund, in cents.
        reason: The customer's reason, shown to the approver.
    """
    # Opening the card again returns the existing one. Impri is the record:
    # whoever confirmed the paused call, only an approved card pays.
    card = open_card(run_context.session_id, run_context.run_id,
                     {"order_id": order_id, "amount_cents": amount_cents, "reason": reason})
    # "executed": an earlier continue paid and this one repeats the call.
    if card["status"] not in ("approved", "executed"):
        return f"not paid: card {card['status']}"

    # The reviewer may have edited the amount as text: parse it, allow only lower.
    amount = str(card["payload"].get("amount", ""))
    cents = int(Decimal(amount) * 100) if re.fullmatch(r"\d{1,7}(\.\d{1,2})?", amount) else 0
    if not 0 < cents <= amount_cents:
        report_result(card["id"], "execute_failed", "edited amount out of range")
        return "not paid: edited amount out of range"

    # The card id is the payment API's idempotency key: running this call
    # again returns the first refund instead of paying twice.
    res = httpx.post(f"{os.environ['PAYMENTS_URL']}/refunds",
                     headers={"Idempotency-Key": card["id"]},
                     json={"order_id": order_id, "amount_cents": cents}, timeout=30)
    if not res.is_success:
        report_result(card["id"], "execute_failed", f"refund API: HTTP {res.status_code}")
        return f"not paid: refund API HTTP {res.status_code}"
    refund_id = res.json()["id"]
    report_result(card["id"], "executed", f"refund {refund_id}")
    return f"refunded {cents} cents, refund {refund_id}"


refund_agent = Agent(
    name="Refund agent",
    model=OpenAIChat(id="gpt-5.4-mini"),
    instructions="You handle refund requests. Call issue_refund with the order id, "
                 "the amount in cents and the customer's reason.",
    tools=[issue_refund],
    # The paused run is stored here, so another process can continue it.
    db=SqliteDb(db_file="agno.db"),
)
```

---

## First process: run to the pause, open a card, exit

`agent.run()` returns with `is_paused` and `active_requirements`, one per paused call, each holding the model's arguments in `tool_execution.tool_args`. The run is stored in `agno.db`, so nothing has to wait in memory.

```python
# ask.py
import sys

from agent import refund_agent
from impri import open_card

# One session per support ticket, e.g. python ask.py ticket-4411 "Refund order A-1001 ..."
run = refund_agent.run(sys.argv[2], session_id=sys.argv[1])

if run.is_paused:
    # The run is stored and this process can exit. Each paused call gets a card.
    for req in run.active_requirements:
        card = open_card(run.session_id, run.run_id, req.tool_execution.tool_args)
        print(f"waiting for approval: card {card['id']}, run {run.run_id}")
else:
    print(run.content)
```

---

## Second process: the webhook decides and continues

Impri signs every callback over `timestamp.nonce.body` with the project's webhook secret (see [webhooks](webhooks.md)). The handler checks the signature, then reads the card: the callback is a doorbell, the card is the record. Agno doesn't wait for the rest of a run's paused calls: `continue_run()` rejects each one that isn't confirmed. So the handler continues only when every card of the run is decided.

```python
# webhook.py
import hashlib
import hmac
import json
import os
import threading
import time
from urllib.parse import unquote

from agno.run.base import RunStatus
from fastapi import FastAPI, Request, Response
from fastapi.concurrency import run_in_threadpool

from agent import refund_agent
from impri import impri, open_card

app = FastAPI()

# Agno has no claim on a paused run: two continue_run() calls at once both run
# the model and the tool. One lock per run (striped) serialises this worker's callbacks.
LOCKS = [threading.Lock() for _ in range(64)]


def valid_signature(body: bytes, headers) -> bool:
    """Impri signs `timestamp.nonce.body` with the project's webhook secret."""
    ts = headers.get("x-impri-timestamp", "")
    nonce = headers.get("x-impri-nonce", "")
    if not ts.isdigit() or abs(time.time() - int(ts)) > 300:
        return False
    expected = "sha256=" + hmac.new(os.environ["IMPRI_WEBHOOK_SECRET"].encode(),
                                    f"{ts}.{nonce}.".encode() + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, headers.get("x-impri-signature", ""))


def decide_and_continue(action_id: str) -> int:
    # The webhook is a doorbell: the card says what was decided, and for which run.
    card = impri(f"/v1/actions/{action_id}")
    parts = [unquote(p) for p in str(card.get("idempotency_key") or "").split("/")]
    if len(parts) != 4 or parts[0] != "agno" or card["status"] not in ("approved", "rejected", "expired"):
        return 204  # just created, already executed, or not ours
    _, session_id, run_id, _ = parts
    with LOCKS[hash(run_id) % len(LOCKS)]:
        return continue_if_decided(session_id, run_id)


def continue_if_decided(session_id: str, run_id: str) -> int:
    run = refund_agent.get_run_output(run_id=run_id, session_id=session_id)
    if run is None or run.status != RunStatus.paused:
        return 410  # already continued; continue_run() on a finished run would fork it

    # continue_run() rejects every paused call that isn't confirmed, so wait
    # until each card of this run is decided.
    decided = []
    for req in run.active_requirements:
        other = open_card(session_id, run_id, req.tool_execution.tool_args)
        if other["status"] == "pending":
            return 204  # the last card's callback continues the run
        decided.append((req, other))
    for req, other in decided:
        if other["status"] == "approved":
            req.confirm()
        else:
            req.reject(note=f"The refund was not approved (Impri card {other['status']}).")

    out = refund_agent.continue_run(run_id=run_id, session_id=session_id,
                                    requirements=run.requirements)
    if out.is_paused:  # the model asked for another refund: it gets its own card
        for req in out.active_requirements:
            open_card(out.session_id, out.run_id, req.tool_execution.tool_args)
    else:
        print(f"run {run_id}: {out.content}")  # reply to the customer here
    return 204


@app.post("/impri/webhook")
async def webhook(request: Request) -> Response:
    body = await request.body()
    if not valid_signature(body, request.headers):
        return Response(status_code=401)
    action_id = json.loads(body)["action_id"]
    # A 5xx (an exception here) makes Impri retry after 1 min, 5 min, 25 min, 2 h and 12 h.
    return Response(status_code=await run_in_threadpool(decide_and_continue, action_id))
```

---

## What happened when we ran it

On 2026-12-21 we ran these four files with agno 3.3.5, SQLAlchemy 2.1.10, FastAPI 0.168.3 and Python 3.12 against a local Impri server and a stub payment API (ruff clean). A scripted OpenAI-compatible server stood in for `gpt-5.4-mini` through `OPENAI_BASE_URL`, so the files ran unchanged. One install detail: `from agno.db.sqlite import SqliteDb` failed until greenlet was installed, so install `sqlalchemy[asyncio]`, not plain `sqlalchemy`.

| Case | Result |
|---|---|
| Approved in Impri | Impri's callback continued the run in the webhook process: one refund of 12,000 cents, card `executed`, and the model got "refunded 12000 cents" as the tool result |
| Amount edited to `80.00` | One refund of 8,000 cents |
| Amount edited to `500.00` or `abc` | No refund; card `execute_failed`, "edited amount out of range" |
| Rejected, or card expired | `reject(note)`; the model got "The refund was not approved (Impri card rejected)." as the tool result |
| Two refunds in one model turn | One pause, two requirements, two cards. The first decision got a 204 and waited; the second continued the run: two refunds, one reply. With one approved and one rejected: one refund, and the model got both outcomes |
| `continue_run()` with one of two paused calls confirmed | The other call was rejected (the model got "Function call was rejected by the user") and the run completed: Agno doesn't wait, the handler does |
| Payment API returned 503 | Card `execute_failed`; the model was told the refund failed |
| `confirm()` and `continue_run()` called directly while the card was pending | "not paid: card pending". The run completed, so the later approval got a 410 and paid nothing |
| Correctly signed callback for a pending card | 204; nothing ran |
| Wrong secret, 10-minute-old timestamp, body changed after signing | 401 |
| `continue_run()` on a completed run, without the status check | No error: Agno forked a sibling run (new `run_id`, `forked_from_run_id` set to the old one) and called the model again. With the check: 410 |
| Two callbacks at once for one paused run, without the lock | Both continued it: the tool ran twice (the payment API returned the first refund for the repeated key) and the model answered twice. With the lock: one continue, the other got 410 |
| Worker killed mid-payment (the payment took 20 s) | Impri's delivery timed out after 10 s. Agno still stored the run as paused, so Impri's retry about two minutes later continued it and the payment API returned the first refund for the same key: one refund, card `executed` |

---

## What the code depends on

- **Both processes share the database.** The webhook continues a run it never started, by `run_id` and `session_id`. Here it is a SQLite file; in production, a database both reach (Agno ships adapters for Postgres, MySQL and others).
- **Continue only a paused run.** `continue_run()` on a completed run starts a new model turn instead of failing, which is why a late or repeated callback gets a 410.
- **One continue at a time.** Agno has no claim on a paused run. The lock covers one worker process; with several, take a lock they share, such as a row lock in your database. Either way, the card id as the payment's idempotency key keeps a repeat to one refund.
- **Answer after the continue.** An exception becomes a 500, and Impri retries after 1 minute, 5 minutes, 25 minutes, 2 hours and 12 hours. A model turn longer than Impri's 10-second wait costs one extra callback, which finds the card `executed` (204) or the run finished (410).

Impri never runs the refund: the tool does, and only for an approved card. Impri holds the card, notifies the approver, records the decision and the result you report, and retries a webhook you don't answer with a 2xx.

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key with the `propose` scope, and copy the project's webhook secret (`GET /v1/project` with an admin key returns `webhook_secret`). Install `agno openai "sqlalchemy[asyncio]" fastapi uvicorn httpx`, set `IMPRI_API_KEY`, `IMPRI_WEBHOOK_SECRET`, `PUBLIC_URL`, `PAYMENTS_URL` and `OPENAI_API_KEY`, start `uvicorn webhook:app --port 8787`, run `python ask.py ticket-4411 "Refund order A-1001, it arrived broken"` and approve the card in your inbox. To keep everything on your machine, run Impri from [Self-hosting](self-hosting.md) and set `IMPRI_URL` to it. The same pause in other Python frameworks: [Pydantic AI deferred tools](human-in-the-loop-pydantic-ai.md) and [LangChain's HumanInTheLoopMiddleware](human-in-the-loop-for-langchain-agents.md); the three calls underneath: [how to add human approval to an AI agent](how-to-add-human-approval-to-an-ai-agent.md).
