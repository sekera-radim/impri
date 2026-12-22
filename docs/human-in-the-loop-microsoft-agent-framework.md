# Microsoft Agent Framework Human-in-the-Loop Approval

Pause a Microsoft Agent Framework tool until a person approves: store the AgentSession in Python and resume it from an Impri webhook in another process.

---

## How tool approval works in Agent Framework

In Microsoft Agent Framework, a tool marked `@tool(approval_mode="always_require")` doesn't run when the model calls it. The run ends, and `result.user_input_requests` holds one approval request per call. You answer each with `to_function_approval_response(True)` or `False` in a new run on the same `AgentSession`, and only then does the tool run.

Who gets asked is up to you: the examples in Microsoft's [tool approval page](https://learn.microsoft.com/en-us/agent-framework/agents/tools/tool-approval) use `input()` in the same process. To let a manager approve an hour later, on a phone, three things have to be added: a stored session, a card the manager can open, and a second process that resumes. Below, [Impri](how-to-add-human-approval-to-an-ai-agent.md) is the card and its signed webhook starts the second process.

| | Python | .NET |
|---|---|---|
| Mark the tool | `@tool(approval_mode="always_require")` | `new ApprovalRequiredAIFunction(fn)` |
| Find the requests | `result.user_input_requests` | `ToolApprovalRequestContent` in the response messages |
| Answer one | `request.to_function_approval_response(True)` | `request.CreateResponse(true)` |
| Store the session | `session.to_dict()`, `AgentSession.from_dict(...)` | `SerializeSessionAsync`, `DeserializeSessionAsync` |

The .NET names are from Microsoft's docs and the framework's source (read 2026-12-22). The code on this page is Python, and we ran it.

---

## Open one Impri card per approval request

The card's `idempotency_key` names the session and the approval request. Impri answers a second `POST /v1/actions` with the same key by returning the first card, so any process can open the card again to read the decision.

```python
# impri.py
import os
from urllib.parse import quote, unquote

import httpx

IMPRI_URL = os.environ.get("IMPRI_URL", "https://api.impri.dev")
HEADERS = {"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"}


async def impri(path: str, body: dict | None = None) -> dict:
    """GET when there is no body, POST otherwise. Raises on any non-2xx."""
    async with httpx.AsyncClient(base_url=IMPRI_URL, headers=HEADERS, timeout=8) as http:
        res = await (http.get(path) if body is None else http.post(path, json=body))
        res.raise_for_status()
        return res.json()


def card_key(session_id: str, request_id: str) -> str:
    return f"maf/{quote(session_id, safe='')}/{quote(request_id, safe='')}"


def session_of(card: dict) -> str | None:
    parts = str(card.get("idempotency_key") or "").split("/")
    return unquote(parts[1]) if len(parts) == 3 and parts[0] == "maf" else None


async def open_card(session_id: str, request_id: str, args: dict) -> dict:
    """One card per approval request. Opening it again returns the same card."""
    dollars = f"{args['amount_cents'] / 100:.2f}"
    return await impri("/v1/actions", {
        "kind": "refund.issue",
        "title": f"Refund ${dollars} on order {args['order_id']}",
        "preview": {"format": "markdown", "body": args["reason"]},
        "payload": {"order_id": args["order_id"], "amount": dollars},
        "editable": ["payload.amount"],
        "expires_in": 24 * 3600,
        "idempotency_key": card_key(session_id, request_id),
        "callback_url": f"{os.environ['PUBLIC_URL']}/impri/webhook",
    })


async def report_result(card_id: str, status: str, detail: str) -> None:
    try:
        await impri(f"/v1/actions/{card_id}/result", {"status": status, "detail": detail})
    except httpx.HTTPStatusError as err:
        if err.response.status_code != 409:  # 409: an earlier try already reported
            raise
```

---

## Store the session, not just the question

The pending request lives inside the `AgentSession`, and Agent Framework ignores an approval that the session never asked for. So the whole session goes to the database, next to its open requests. `claim()` is there because two processes that load the same stored session would both run the tool.

```python
# store.py
import json
import sqlite3
import time

from agent_framework import AgentSession, Content

LEASE = 120  # seconds; longer than your slowest model turn plus tool call

db = sqlite3.connect("sessions.db", isolation_level=None, timeout=10)
db.execute("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, session TEXT NOT NULL,"
           " pending TEXT NOT NULL, claimed_at REAL NOT NULL DEFAULT 0)")


def load(session_id: str) -> tuple[AgentSession, list[Content]] | None:
    row = db.execute("SELECT session, pending FROM sessions WHERE id = ?", (session_id,)).fetchone()
    if row is None:
        return None
    return AgentSession.from_dict(json.loads(row[0])), [Content.from_dict(r) for r in json.loads(row[1])]


def save(session: AgentSession, pending: list[Content]) -> None:
    """Store the session and its open approval requests, and release the claim."""
    db.execute("INSERT INTO sessions (id, session, pending) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE"
               " SET session = excluded.session, pending = excluded.pending, claimed_at = 0",
               (session.session_id, json.dumps(session.to_dict()), json.dumps([r.to_dict() for r in pending])))


def claim(session_id: str) -> bool:
    """Only one process may resume a session. A dead one's claim lapses after LEASE."""
    now = time.time()
    return db.execute("UPDATE sessions SET claimed_at = ? WHERE id = ? AND claimed_at < ?",
                      (now, session_id, now - LEASE)).rowcount == 1


def release(session_id: str) -> None:
    db.execute("UPDATE sessions SET claimed_at = 0 WHERE id = ?", (session_id,))
```

---

## The tool pays only for an approved card

Agent Framework passes the approval to the tool in `ctx.metadata["approval_response"]`, with the same id as the request, and leaves `ctx` out of the schema the model sees. `OpenAIChatCompletionClient` keeps the conversation in the session, so the stored row is all the second process needs.

```python
# agent.py
import os
import re
from decimal import Decimal

import httpx
from agent_framework import Agent, AgentSession, Content, FunctionInvocationContext, Message, tool
from agent_framework.openai import OpenAIChatCompletionClient

import store
from impri import open_card, report_result


@tool(approval_mode="always_require")
async def issue_refund(order_id: str, amount_cents: int, reason: str, ctx: FunctionInvocationContext) -> str:
    """Refund all or part of an order. A person approves every refund first."""
    approval = ctx.metadata.get("approval_response")
    if approval is None or ctx.session is None:
        return "not paid: no approval"
    # Opening the card again returns the existing one. Impri is the record:
    # whoever answered the approval request, only an approved card pays.
    card = await open_card(ctx.session.session_id, approval.id,
                           {"order_id": order_id, "amount_cents": amount_cents, "reason": reason})
    # "executed": an earlier try paid, died before saving, and this one repeats it.
    if card["status"] not in ("approved", "executed"):
        return f"not paid: card {card['status']}"

    # The reviewer may have edited the amount as text: parse it, allow only lower.
    amount = str(card["payload"].get("amount", ""))
    cents = int(Decimal(amount) * 100) if re.fullmatch(r"\d{1,7}(\.\d{1,2})?", amount) else 0
    if not 0 < cents <= amount_cents:
        await report_result(card["id"], "execute_failed", "edited amount out of range")
        return "not paid: edited amount out of range"

    # The card id is the payment API's idempotency key: a repeat of this call
    # returns the first refund instead of paying twice.
    async with httpx.AsyncClient(timeout=30) as http:
        res = await http.post(f"{os.environ['PAYMENTS_URL']}/refunds",
                              headers={"Idempotency-Key": card["id"]},
                              json={"order_id": order_id, "amount_cents": cents})
    if not res.is_success:
        await report_result(card["id"], "execute_failed", f"refund API: HTTP {res.status_code}")
        return f"not paid: refund API HTTP {res.status_code}"
    refund_id = res.json()["id"]
    await report_result(card["id"], "executed", f"refund {refund_id}")
    return f"refunded {cents} cents, refund {refund_id}"


refund_agent = Agent(
    client=OpenAIChatCompletionClient(model="gpt-5.4-mini"),
    name="RefundAgent",
    instructions="You handle refund requests. Call issue_refund with the order id, "
                 "the amount in cents and the customer's reason.",
    tools=[issue_refund],
)


async def run_turn(session: AgentSession, messages: str | list[Message]) -> str | None:
    """Run until the agent answers or needs approval. Returns the answer, or None while waiting."""
    result = await refund_agent.run(messages, session=session)
    pending = [r for r in result.user_input_requests if r.type == "function_approval_request"]
    store.save(session, pending)  # first the session, then the cards that point to it
    await open_cards(session, pending)
    return None if pending else result.text


async def open_cards(session: AgentSession, pending: list[Content]) -> list[dict]:
    return [await open_card(session.session_id, r.id, r.function_call.parse_arguments()) for r in pending]
```

```python
# ask.py
import asyncio
import sys

import store
from agent import open_cards, refund_agent, run_turn


async def main(session_id: str, text: str) -> None:
    saved = store.load(session_id)
    session, pending = saved or (refund_agent.create_session(session_id=session_id), [])
    if pending:  # still waiting: make sure every request has its card
        await open_cards(session, pending)
        print("this ticket is already waiting for approval")
        return
    print(await run_turn(session, text) or "waiting for approval in Impri")


# One session per support ticket, e.g. python ask.py ticket-4411 "Refund order A-1001 ..."
asyncio.run(main(sys.argv[1], sys.argv[2]))
```

---

## The webhook resumes the run

Impri signs each callback with the project's webhook secret (see [webhooks](webhooks.md)). The handler checks the signature, reads the card and answers the approval request.

```python
# webhook.py
import hashlib
import hmac
import json
import os
import time

from agent_framework import Message
from fastapi import FastAPI, Request, Response

import store
from agent import open_cards, run_turn
from impri import impri, session_of

app = FastAPI()


def valid_signature(body: bytes, headers) -> bool:
    """Impri signs `timestamp.nonce.body` with the project's webhook secret."""
    ts = headers.get("x-impri-timestamp", "")
    nonce = headers.get("x-impri-nonce", "")
    if not ts.isdigit() or abs(time.time() - int(ts)) > 300:
        return False
    expected = "sha256=" + hmac.new(os.environ["IMPRI_WEBHOOK_SECRET"].encode(),
                                    f"{ts}.{nonce}.".encode() + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, headers.get("x-impri-signature", ""))


@app.post("/impri/webhook")
async def webhook(request: Request) -> Response:
    body = await request.body()
    if not valid_signature(body, request.headers):
        return Response(status_code=401)
    # The callback is a doorbell: the card says what was decided, and for which session.
    card = await impri(f"/v1/actions/{json.loads(body)['action_id']}")
    session_id = session_of(card)
    if session_id is None or card["status"] == "pending" or store.load(session_id) is None:
        return Response(status_code=204)
    if not store.claim(session_id):
        return Response(status_code=503)  # another callback is resuming it: Impri retries
    try:
        await resume(session_id)
    finally:
        store.release(session_id)
    return Response(status_code=204)


async def resume(session_id: str) -> None:
    session, pending = store.load(session_id)  # read again: the claim is ours now
    cards = await open_cards(session, pending)
    # Answer every decided request. Agent Framework keeps the answers in the session
    # and runs nothing until each request of that model turn has one.
    decisions = [r.to_function_approval_response(c["status"] in ("approved", "executed"))
                 for r, c in zip(pending, cards) if c["status"] != "pending"]
    if not decisions:
        return  # already resumed by an earlier callback
    answer = await run_turn(session, [Message(role="user", contents=decisions)])
    if answer is not None:
        print(f"session {session_id}: {answer}", flush=True)  # reply to the customer here
```

---

## What happened when we ran it

On 2026-12-22 we ran these files with agent-framework-core 1.29.0, agent-framework-openai 1.19.1 and FastAPI 0.168.4 against a local Impri server and a stub payment API. A scripted OpenAI-compatible server stood in for the model through `OPENAI_BASE_URL`.

| Case | Result |
|---|---|
| Approved in Impri | Impri's callback resumed the session in the webhook process: one refund of 12,000 cents, card `executed` |
| Amount edited to `80.00` | One refund of 8,000 cents |
| Amount edited to `500.00` or `abc` | No refund, card `execute_failed` |
| Rejected, or expired | No refund. In both cases the model got "Error: Tool call invocation was rejected by user." |
| Two refunds in one model turn | Two cards. After the first approval nothing ran; after the second both refunds ran. With one approved and one rejected: one refund |
| Approval sent while the card was still pending | "not paid: card pending" |
| Two callbacks at once | One resumed the session, the other got a 503. One refund |
| Worker killed mid-payment | The stored session was untouched. Impri's retry two minutes later found the claim lapsed and resumed it; the payment API returned the first refund for the same key: one refund, card `executed` |
| Payment API returned 503 | No refund, card `execute_failed`, and the model was told |
| Wrong secret, old timestamp or changed body | 401 |

We also tried the framework's approval alone, without Impri or the claim:

| Approval response | What Agent Framework did |
|---|---|
| Sent on another session, or made up | Ignored it with a logged warning; the tool didn't run |
| Sent twice on the same session | Ran the tool once |
| Sent to two copies loaded from one stored session | Ran the tool twice |
| Arguments changed inside the response (12000 → 8000) | Ran the tool with the original 12000 |
| Tool called directly with `issue_refund.invoke(...)` | Ran the tool: `approval_mode` applies only to calls the model makes |

---

## What to keep when you adapt it

- **Read edits from the card.** The framework runs the arguments it recorded, so a lower amount has to come from Impri's `payload`, as the tool does here.
- **Claim before you resume.** The framework's check lives in the session object, so it can't see another process. Set `LEASE` longer than your slowest turn; a retry that arrives earlier gets a 503, and Impri's next one comes about 5 minutes later. If a turn outlives it anyway, the card id as the payment's idempotency key still keeps it to one refund, provided your payment API honours that key.
- **Don't send a new user message to a waiting session.** `ask.py` refuses to, because saving that turn would overwrite the stored requests.
- **Cover the gap after `save()`.** If a process dies after storing the session and before opening the cards, nobody gets asked. Running `ask.py` for that ticket again opens the missing cards; in production, do the same from a scheduled check.
- **Tell the customer why, if it matters.** `False` carries no reason. To tell a rejection from an expiry, read the card's `status`.

Impri never runs the refund. It holds the card, notifies the approver, records the decision and your result, and retries a webhook that fails.

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key with the `actions` scope and copy the webhook secret (`GET /v1/project` with an admin key returns `webhook_secret`). Run `pip install agent-framework-openai fastapi uvicorn httpx`, set `IMPRI_API_KEY`, `IMPRI_WEBHOOK_SECRET`, `PUBLIC_URL`, `PAYMENTS_URL` and `OPENAI_API_KEY`, and start `uvicorn webhook:app --port 8787`. Then, in the same directory (both processes use `sessions.db`), run `python ask.py ticket-4411 "Refund order A-1001, 120 dollars, it arrived broken"` and approve the card in your inbox. To keep everything on your machine, [self-host Impri](self-hosting.md) and set `IMPRI_URL`.

Still on an older Microsoft framework? See [Semantic Kernel](human-in-the-loop-semantic-kernel.md) and [AutoGen](human-approval-autogen-agents.md). For how other frameworks pause, see [human-in-the-loop tools compared](hitl-tools-for-llm-agents-compared.md).
