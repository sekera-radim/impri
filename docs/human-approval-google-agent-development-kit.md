# Google ADK Human-in-the-Loop: Approve Tool Calls

Pause a Google ADK tool with request_confirmation(), let someone outside the chat approve it in an inbox, and resume the session from a signed webhook.

---

## How ADK pauses a tool, and who answers

ADK pauses a tool call when the tool calls `tool_context.request_confirmation()`, or when you wrap it as `FunctionTool(fn, require_confirmation=True)`. The runner emits an `adk_request_confirmation` call and the turn ends. The tool runs again once a message with that call's id answers `{"confirmed": true}` or `false`. To let someone else decide, later and elsewhere, the tool opens an Impri card and Impri's webhook sends the answer.

What ADK gives you, from its [tool confirmation page](https://adk.dev/tools-custom/confirmation/) (read 2026-12-24):

| You need | ADK has |
|---|---|
| Yes or no before a tool runs | `FunctionTool(fn, require_confirmation=True)`, or a function that decides from the arguments |
| A message and structured data from the approver | `tool_context.request_confirmation(hint=..., payload=...)` |
| A place to click | A dialog in the ADK web interface |
| An answer from somewhere else | A `FunctionResponse` named `adk_request_confirmation`, sent to the runner or the API server's `/run_sse` |

That last row is where an approval inbox plugs in. ADK doesn't notify anybody, and it doesn't check who sent the answer: whatever can post to the session can confirm the call. So in the code below the confirmation only wakes the tool up. What it may pay is read from the card.

---

## The tool asks first and pays only for an approved card

The card's `idempotency_key` names the user, the session and the tool call. ADK keeps the same `function_call_id` when it runs the call again, so opening the card a second time returns the first card, now with its decision.

```python
# impri.py
import os
from urllib.parse import quote

import httpx

IMPRI_URL = os.environ.get("IMPRI_URL", "https://api.impri.dev")
HEADERS = {"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"}


async def impri(path: str, body: dict | None = None) -> dict:
    """GET when there is no body, POST otherwise. Raises on any non-2xx."""
    async with httpx.AsyncClient(base_url=IMPRI_URL, headers=HEADERS, timeout=15) as client:
        res = await (client.get(path) if body is None else client.post(path, json=body))
    res.raise_for_status()
    return res.json()


async def open_card(user_id: str, session_id: str, call_id: str, args: dict) -> dict:
    """One card per tool call. Opening it again returns the same card."""
    dollars = f"{args['amount_cents'] / 100:.2f}"
    return await impri("/v1/actions", {
        "kind": "refund.issue",
        "title": f"Refund ${dollars} on order {args['order_id']}",
        "preview": {"format": "markdown", "body": args["reason"]},
        "payload": {"order_id": args["order_id"], "amount": dollars},
        "editable": ["payload.amount"],
        "expires_in": 24 * 3600,
        # The webhook reads the session and the call back from this key.
        "idempotency_key": "/".join(["adk", *(quote(p, safe="") for p in (user_id, session_id, call_id))]),
        "callback_url": f"{os.environ['PUBLIC_URL']}/impri/webhook",
    })


async def report_result(card_id: str, status: str, detail: str) -> None:
    """A 409 means a result is already recorded: an earlier try got there first."""
    try:
        await impri(f"/v1/actions/{card_id}/result", {"status": status, "detail": detail})
    except httpx.HTTPStatusError as err:
        if err.response.status_code != 409:
            raise
```

```python
# agent.py
import os
import re
from decimal import Decimal

import httpx
from google.adk.agents import Agent
from google.adk.runners import Runner
from google.adk.sessions import DatabaseSessionService
from google.adk.tools import ToolContext

from impri import open_card, report_result


async def issue_refund(order_id: str, amount_cents: int, reason: str, tool_context: ToolContext) -> dict:
    """Refund all or part of an order. A person approves every refund first.

    Args:
        order_id: The order to refund.
        amount_cents: The amount to refund, in cents.
        reason: The customer's reason, shown to the approver.
    """
    card = await open_card(tool_context.user_id, tool_context.session.id, tool_context.function_call_id,
                           {"order_id": order_id, "amount_cents": amount_cents, "reason": reason})
    if not tool_context.tool_confirmation:
        tool_context.request_confirmation(hint=f"Waiting for Impri card {card['id']}")
        tool_context.actions.skip_summarization = True  # end the turn here
        return {"status": "waiting for approval"}

    # Impri is the record: whoever confirmed the call, only an approved card pays.
    # "executed": an earlier resume paid and this one repeats the call.
    if card["status"] not in ("approved", "executed"):
        return {"status": f"not paid: card {card['status']}"}

    # The reviewer may have edited the amount as text: parse it, allow only lower.
    amount = str(card["payload"].get("amount", ""))
    cents = int(Decimal(amount) * 100) if re.fullmatch(r"\d{1,7}(\.\d{1,2})?", amount) else 0
    if not 0 < cents <= amount_cents:
        await report_result(card["id"], "execute_failed", "edited amount out of range")
        return {"status": "not paid: edited amount out of range"}

    # The card id is the payment API's idempotency key: a repeat returns the first refund.
    async with httpx.AsyncClient(timeout=30) as client:
        res = await client.post(f"{os.environ['PAYMENTS_URL']}/refunds",
                                headers={"Idempotency-Key": card["id"]},
                                json={"order_id": order_id, "amount_cents": cents})
    if not res.is_success:
        await report_result(card["id"], "execute_failed", f"refund API: HTTP {res.status_code}")
        return {"status": f"not paid: refund API HTTP {res.status_code}"}
    refund_id = res.json()["id"]
    await report_result(card["id"], "executed", f"refund {refund_id}")
    return {"status": "refunded", "amount_cents": cents, "refund_id": refund_id}


refund_agent = Agent(
    name="refund_agent",
    model="gemini-flash-latest",
    instruction="You handle refund requests. Call issue_refund with the order id, "
                "the amount in cents and the customer's reason.",
    tools=[issue_refund],
)

APP = "refunds"
# The paused call is stored here, so another process can resume it.
sessions = DatabaseSessionService("sqlite+aiosqlite:///adk.db")
runner = Runner(app_name=APP, agent=refund_agent, session_service=sessions)
```

---

## First process: run to the pause, then exit

The tool opens the card itself, so this script only prints which card the run is waiting for.

```python
# ask.py
import asyncio
import sys

from google.genai import types

from agent import APP, runner, sessions


async def main(user_id: str, session_id: str, text: str) -> None:
    if not await sessions.get_session(app_name=APP, user_id=user_id, session_id=session_id):
        await sessions.create_session(app_name=APP, user_id=user_id, session_id=session_id)
    message = types.Content(role="user", parts=[types.Part(text=text)])
    async for event in runner.run_async(user_id=user_id, session_id=session_id, new_message=message):
        for call in event.get_function_calls():
            if call.name == "adk_request_confirmation":
                print(call.args["toolConfirmation"]["hint"])
        if event.is_final_response() and event.content and event.content.parts and event.content.parts[0].text:
            print(event.content.parts[0].text)


# e.g. python ask.py customer-7 ticket-4411 "Refund order A-1001, it arrived broken"
asyncio.run(main(*sys.argv[1:4]))
```

---

## Second process: the webhook resumes the session

Impri signs every callback with the project's webhook secret (see [webhooks](webhooks.md)). The handler checks the signature, reads the card, finds the confirmation request that belongs to the tool call, and answers it.

```python
# webhook.py
import asyncio
import hashlib
import hmac
import json
import os
import time
from urllib.parse import unquote

from fastapi import FastAPI, Request, Response
from google.genai import types

from agent import APP, runner, sessions
from impri import impri

app = FastAPI()
# One resume at a time per session, in this worker process.
LOCKS = [asyncio.Lock() for _ in range(64)]


def valid_signature(body: bytes, headers) -> bool:
    """Impri signs `timestamp.nonce.body` with the project's webhook secret."""
    ts = headers.get("x-impri-timestamp", "")
    nonce = headers.get("x-impri-nonce", "")
    if not ts.isdigit() or abs(time.time() - int(ts)) > 300:
        return False
    expected = "sha256=" + hmac.new(os.environ["IMPRI_WEBHOOK_SECRET"].encode(),
                                    f"{ts}.{nonce}.".encode() + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, headers.get("x-impri-signature", ""))


async def resume(action_id: str) -> int:
    # The webhook is a doorbell: the card says what was decided, and for which call.
    card = await impri(f"/v1/actions/{action_id}")
    parts = [unquote(p) for p in str(card.get("idempotency_key") or "").split("/")]
    if len(parts) != 4 or parts[0] != "adk" or card["status"] not in ("approved", "rejected", "expired"):
        return 204  # just created, already executed, or not ours
    _, user_id, session_id, call_id = parts

    async with LOCKS[hash(session_id) % len(LOCKS)]:
        session = await sessions.get_session(app_name=APP, user_id=user_id, session_id=session_id)
        calls = [c for e in session.events for c in e.get_function_calls()] if session else []
        request = next((c for c in calls if c.name == "adk_request_confirmation"
                        and c.args["originalFunctionCall"]["id"] == call_id), None)
        if request is None:
            return 503  # the pause isn't stored yet: Impri tries again
        answer = types.Part(function_response=types.FunctionResponse(
            id=request.id, name=request.name, response={"confirmed": card["status"] == "approved"}))
        async for event in runner.run_async(user_id=user_id, session_id=session_id,
                                            new_message=types.Content(role="user", parts=[answer])):
            if event.is_final_response() and event.content and event.content.parts and event.content.parts[0].text:
                print(f"{session_id}: {event.content.parts[0].text}", flush=True)  # reply to the customer here
    return 204


@app.post("/impri/webhook")
async def webhook(request: Request) -> Response:
    body = await request.body()
    if not valid_signature(body, request.headers):
        return Response(status_code=401)
    # A 5xx (an exception here) makes Impri retry after 1 min, 5 min, 25 min, 2 h and 12 h.
    return Response(status_code=await resume(json.loads(body)["action_id"]))
```

---

## What happened when we ran it

On 2026-12-24 we ran these four files with google-adk 2.17.1, SQLAlchemy 2.1.10, FastAPI 0.168.4 and Python 3.12 against a local Impri server and a stub payment API. A scripted server stood in for Gemini through `GOOGLE_GEMINI_BASE_URL`, so the files ran unchanged.

| Case | Result |
|---|---|
| Approved in Impri | Impri's callback resumed the session in the webhook process: one refund of 12,000 cents, card `executed` |
| Amount edited to `80.00` | One refund of 8,000 cents |
| Amount edited to `500.00` or `abc` | No refund, card `execute_failed` |
| Rejected, or card expired | No refund; the model got "not paid: card rejected" or "not paid: card expired" |
| Two refunds in one model turn | Two cards. ADK doesn't wait for both: the first approval paid the first refund, and the model answered while the second still said "waiting for approval" |
| The customer wrote again while the card was open | The model answered; the later approval still paid the refund |
| `{"confirmed": true}` sent to the session while the card was pending | "not paid: card pending". ADK treats the request as answered, so approving the card afterwards paid nothing and the card stayed `approved` |
| Same callback twice at once, one worker | One payment call |
| Same callback twice at once, two workers | The tool ran in both. The payment API returned the first refund for the repeated key, and one worker failed with ADK's `StaleSessionError` (a 500, so Impri would retry) |
| Worker killed during the payment, callback sent again after a restart | The tool ran again with the same key: one refund, card `executed` |
| Payment API returned 503 | Card `execute_failed`, and the model was told |
| Wrong secret, 10-minute-old timestamp, changed body | 401 |

---

## Before you rely on it

- **The session has to outlive the process.** `InMemorySessionService` loses the paused call on a restart. ADK's page lists `DatabaseSessionService` and `VertexAiSessionService` as unsupported with tool confirmation. With 2.17.1 and SQLite, `DatabaseSessionService` handled every case above. We didn't test other databases or Vertex AI, so run your own approve, reject and restart before you ship.
- **Give the payment API the card id as its idempotency key.** The lock covers one worker process. Across workers, that key is what keeps a repeated call to one refund.
- **Word the reply for a half-finished turn.** With two cards in one turn the model answers after each decision, so tell it in the instruction to say what is still waiting.
- **With ADK's Resume feature on**, the answer also needs the `invocation_id` of the paused run, [according to the same page](https://adk.dev/tools-custom/confirmation/). The code above doesn't use Resume.

Impri never runs the refund. It holds the card, notifies the approver (email, web push, ntfy, Slack, Discord, Telegram or your own webhook), and records the decision and the result your tool reports.

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key with the `propose` scope, and copy the project's webhook secret (`GET /v1/project` with an admin key returns `webhook_secret`). Run `pip install "google-adk[db]" fastapi uvicorn httpx`; without the `db` extra the `DatabaseSessionService` import fails. Set `IMPRI_API_KEY`, `IMPRI_WEBHOOK_SECRET`, `PUBLIC_URL`, `PAYMENTS_URL` and `GOOGLE_API_KEY`, start `uvicorn webhook:app --port 8787`, run `python ask.py customer-7 ticket-4411 "Refund order A-1001, it arrived broken"`, and approve the card in your inbox. To keep everything on your machine, run Impri from [Self-hosting](self-hosting.md) and set `IMPRI_URL` to it. The same pause elsewhere: [Agno](human-approval-agno-agents.md), [Pydantic AI](human-in-the-loop-pydantic-ai.md), or [any agent over REST or MCP](how-to-add-human-approval-to-an-ai-agent.md).
