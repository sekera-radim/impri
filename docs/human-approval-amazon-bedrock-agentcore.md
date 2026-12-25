# Bedrock AgentCore Human-in-the-Loop: Approve Tool Calls

On Amazon Bedrock AgentCore Runtime, a Strands hook can pause the agent before a tool runs, open an Impri card, and resume the session once someone decides.

Nothing waits inside the runtime while the card is open: the invocation returns, the session's microVM may be stopped, and Impri's webhook starts the next invocation with the decision. Below are the two files, what we ran against them on 2026-12-04, and the AgentCore limits that make this shape necessary.

---

## Why the agent can't just wait for the answer

An approval can take hours. AgentCore Runtime doesn't let one invocation wait that long ([quotas](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/bedrock-agentcore-limits.html), [sessions](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-sessions.html), [long-running agents](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-long-run.html), read 2026-12-04):

| Where the agent waits | How long it can wait |
|---|---|
| Inside one `InvokeAgentRuntime` request | 15 minutes (60 minutes for a streaming response) |
| In a background task registered with `app.add_async_task()`, so `/ping` answers `HealthyBusy` | Until the session's maximum lifetime: 8 hours at most |
| Between two invocations of the same session (this page) | As long as the card stays open: Impri's `expires_in` goes up to 30 days |

After 15 idle minutes (the default) the session's microVM is stopped, and "any data stored in memory or written to disk persists only for the compute lifecycle"; the next request with the same session ID gets a new microVM. So the paused agent is saved outside it, and the decision starts the next invocation. Strands' interrupts and session managers cover both.

---

## The agent: open a card, then interrupt

In Strands, `event.interrupt()` inside a `BeforeToolCallEvent` hook stops the agent loop before the tool runs. The call returns with `stop_reason == "interrupt"` and the pauses in `result.interrupts`. When you call the agent again with an `interruptResponse` for that interrupt, Strands runs the hook again from the top, and this time `event.interrupt()` returns your response ([Strands interrupts](https://strandsagents.com/latest/documentation/docs/user-guide/concepts/interrupts/)).

So everything before `event.interrupt()` runs twice. The hook creates the card with `idempotency_key` set to the tool call's `toolUseId`, and the second pass gets the same card back instead of a new one.

```python
import json, os, threading

import httpx
from bedrock_agentcore.runtime import BedrockAgentCoreApp
from strands import Agent, tool
from strands.hooks import AfterToolCallEvent, BeforeToolCallEvent, HookProvider, HookRegistry
from strands.session.file_session_manager import FileSessionManager

import orders, payments  # your own code

impri = httpx.Client(base_url=os.environ.get("IMPRI_URL", "https://api.impri.dev"), timeout=10,
                     headers={"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"})
app = BedrockAgentCoreApp()
one_at_a_time = threading.Lock()  # a session's requests all reach its own microVM: serialize them


@tool
def lookup_order(order_id: str) -> str:
    """Return an order's amount and status."""
    return orders.describe(order_id)


@tool
def issue_refund(order_id: str, amount_eur: float) -> str:
    """Refund an order to the customer."""
    return payments.refund(order_id, amount_eur)


class ImpriGate(HookProvider):
    """Opens an Impri card for each gated tool call and pauses the agent until it is decided."""
    GATED = {"issue_refund"}

    def __init__(self, session_id: str):
        self.session_id = session_id
        self.approved = {}  # toolUseId -> card id, to report the result

    def register_hooks(self, registry: HookRegistry, **kwargs) -> None:
        registry.add_callback(BeforeToolCallEvent, self.check)
        registry.add_callback(AfterToolCallEvent, self.report)

    def check(self, event: BeforeToolCallEvent) -> None:
        use = event.tool_use
        if use["name"] not in self.GATED:
            return
        card = impri.post("/v1/actions", json={  # runs again on resume: same key, same card
            "kind": f"tool.{use['name']}",
            "title": f"{use['name']}: " + ", ".join(f"{k}={v}" for k, v in use["input"].items()),
            "preview": {"format": "plain", "body": json.dumps(use["input"], indent=2)},
            "payload": {"session_id": self.session_id},
            "idempotency_key": use["toolUseId"],
            "callback_url": os.environ["IMPRI_CALLBACK_URL"],
            "expires_in": 24 * 3600,
        }).raise_for_status().json()
        status = event.interrupt("impri", reason={"card_id": card["id"]})  # pauses the first time
        if status == "approved":
            self.approved[use["toolUseId"]] = card["id"]
        else:
            event.cancel_tool = f"Not approved in Impri (card {card['id']}: {status})."

    def report(self, event: AfterToolCallEvent) -> None:
        card_id = self.approved.pop(event.tool_use["toolUseId"], None)
        if card_id:
            ok = event.result["status"] == "success"
            impri.post(f"/v1/actions/{card_id}/result",
                       json={"status": "executed" if ok else "execute_failed"}).raise_for_status()


@app.entrypoint
def invoke(payload: dict, context) -> dict:
    with one_at_a_time:
        sessions = FileSessionManager(session_id=context.session_id, storage_dir=os.environ["SESSION_DIR"])
        agent = Agent(tools=[lookup_order, issue_refund], hooks=[ImpriGate(context.session_id)],
                      session_manager=sessions, callback_handler=None)
        waiting = agent.state.get("waiting") or {}  # card id -> interrupt id

        if "card_id" in payload:  # resume, sent by the webhook receiver
            card = impri.get(f"/v1/actions/{payload['card_id']}").raise_for_status().json()
            if card["id"] not in waiting or card["status"] == "pending":
                return {"status": "nothing_to_resume", "card": card["status"]}
            prompt = [{"interruptResponse": {"interruptId": waiting.pop(card["id"]),
                                             "response": card["status"]}}]
            agent.state.set("waiting", waiting)
        elif waiting:  # paused: a new message can't go in until the cards are decided
            return {"status": "waiting_for_approval", "cards": list(waiting)}
        else:
            prompt = payload["prompt"]

        result = agent(prompt)
        if result.stop_reason != "interrupt":
            return {"status": "done", "answer": str(result)}
        waiting.update({i.reason["card_id"]: i.id for i in result.interrupts})
        agent.state.set("waiting", waiting)
        sessions.sync_agent(agent)  # state set after a run is not saved on its own
        return {"status": "waiting_for_approval", "cards": list(waiting)}


if __name__ == "__main__":
    app.run()
```

`waiting` maps each open card to its interrupt and is saved with the session, so a later invocation, possibly on a new microVM, knows which interrupt a decided card answers. `event.interrupt()` returns the card's status as the entrypoint read it from Impri, never anything from the request body.

Strands 1.69 also ships a ready-made `HumanInTheLoop` intervention (`strands.vended_interventions.hitl`). It pauses the same way, but its interrupt carries only a prompt string, and its inline `ask=` mode waits inside the invocation, which is the 15-minute row above. The hook keeps the card id in the interrupt instead.

---

## The resume: Impri's webhook calls the runtime

Impri posts to the card's `callback_url` when the card is created and again when it is decided or expires ([webhooks](webhooks.md)). A Lambda function URL is enough as the receiver:

```python
import base64, hashlib, hmac, json, os, time

import boto3, httpx

impri = httpx.Client(base_url=os.environ.get("IMPRI_URL", "https://api.impri.dev"), timeout=10,
                     headers={"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"})
agentcore = boto3.client("bedrock-agentcore")


def lambda_handler(event, context):
    """Lambda function URL: Impri calls it on create, decision and expiry of each card."""
    body = event["body"].encode()
    if event.get("isBase64Encoded"):
        body = base64.b64decode(event["body"])
    h = {k.lower(): v for k, v in event["headers"].items()}
    signed = f"{h.get('x-impri-timestamp', '0')}.{h.get('x-impri-nonce', '')}.".encode() + body
    expected = "sha256=" + hmac.new(os.environ["IMPRI_WEBHOOK_SECRET"].encode(), signed,
                                    hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, h.get("x-impri-signature", "")) \
            or abs(time.time() - int(h.get("x-impri-timestamp", "0"))) > 300:
        return {"statusCode": 401}

    card = impri.get(f"/v1/actions/{json.loads(body)['action_id']}").raise_for_status().json()
    if card["status"] in ("approved", "rejected", "expired"):
        agentcore.invoke_agent_runtime(
            agentRuntimeArn=os.environ["AGENT_RUNTIME_ARN"],
            runtimeSessionId=card["payload"]["session_id"],
            payload=json.dumps({"card_id": card["id"]}).encode(),
        )
    return {"statusCode": 200}
```

The receiver checks the signature, then reads the card from the API rather than trusting the body. A `pending` card (the delivery sent at creation) starts nothing; a decided one invokes the runtime with the session ID stored in the card's payload. AgentCore "uses the session header to route requests to the same microVM instance", or starts a new one if the old one was stopped. Package a current `boto3` with the function, allow it to invoke the runtime, and give it a timeout that covers the rest of the agent's run.

---

## What we ran

On 2026-12-04, with strands-agents 1.69.0, bedrock-agentcore 1.30.0 and httpx 0.29: `agent.py` on the SDK's own `BedrockAgentCoreApp` server, a local Impri server from the current source, and `resume_webhook.py` behind a small adapter that turned each real Impri delivery into a function URL event. Swapped out: Bedrock for a scripted model (it asks for `lookup_order`, then `issue_refund`), `boto3` for a stub that validated each call against botocore's `InvokeAgentRuntime` model and forwarded it locally, and `orders` and `payments` for stubs that logged each refund. We didn't deploy to AWS: a stopped microVM was simulated by killing the process.

| Scenario | What happened | Refunds | Card |
|---|---|---|---|
| Approved in the inbox | the webhook resumed the session and the refund ran with the approved arguments; the model wasn't asked again before it ran | 1 | `executed` |
| Rejected | the model got `Not approved in Impri (card act_…: rejected).` as the tool result | 0 | `rejected` |
| Expired (forced on the test server) | the same with `expired` | 0 | `expired` |
| Delivery sent when the card was created | the receiver read `pending` and invoked nothing | 0 | `pending` |
| The decided card delivered again | `nothing_to_resume` | 0 | unchanged |
| Resume before the decision, or with another session's card | `nothing_to_resume` | 0 | `pending` |
| New user message while paused | `waiting_for_approval` with the open card (without that branch, Strands raises `TypeError` and the runtime answers 500) | 0 | `pending` |
| Two refunds in one model turn, one approved, one rejected | two cards; the first resume ran the approved refund and paused again for the other; the second finished the run | 1 | `executed`, `rejected` |
| Process killed while paused, a new one resumed | the session came back from `SESSION_DIR` | 1 | `executed` |
| Two simultaneous resumes of one approved card | one ran, the other got `nothing_to_resume` | 1 | `executed` |
| The same without `one_at_a_time` | both resumed: 8 of 10 sessions refunded twice | 2 | `executed` |
| Impri unreachable when the agent paused | the invocation failed with a 500 (`ConnectError`) before anything ran; the same prompt sent again after Impri was back paused normally | 0 | none |
| Forged signature, or a valid one 10 minutes old | 401 | 0 | none |

The hook ran twice for every approved call; Impri held one card per tool call. The lock matters because AgentCore accepts concurrent requests in one session, and two deliveries of one decision can arrive together.

---

## Where the paused session lives

`FileSessionManager` writes the conversation, the agent state (`waiting`) and Strands' interrupt state to `SESSION_DIR`. Local disk on AgentCore goes away with the microVM, so point `SESSION_DIR` at the runtime's session storage mount (in preview: a `sessionStorage` entry in `filesystemConfigurations`, e.g. `/mnt/workspace`, whose data "persists across stop/resume cycles"), or swap in Strands' `S3SessionManager(session_id=..., bucket=...)`. Keep the directory private: Strands warns when others can read it. We tested `FileSessionManager` on local disk only. Strands has since deprecated both classes and [will remove them in v2.0.0](https://strandsagents.com/docs/user-guide/sdk/agents/session-management/index.md) (read 2026-12-25); its replacement, `SnapshotSessionManager`, is what our [Strands Agents](human-in-the-loop-aws-strands-agents.md) page uses.

---

## What Impri does and doesn't do

Impri stores the card, notifies the people you've set up, records who approved or rejected it and when, and calls your webhook. It doesn't call AWS, issue the refund or judge whether it's right: `payments.refund` does that inside your agent. The gate holds only if `issue_refund` is the agent's only way to move money, so keep the payment credentials out of every other tool.

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key with the `propose` scope, set `IMPRI_API_KEY`, `IMPRI_CALLBACK_URL` (the function URL) and `SESSION_DIR`, and ask the agent for a refund: the card appears in your inbox. To keep approvals on your own infrastructure, follow [Self-hosting](self-hosting.md) and set `IMPRI_URL`. Without AgentCore, with the pause inside the tool: [Strands Agents](human-in-the-loop-aws-strands-agents.md). The same pattern in other frameworks: [OpenAI Agents SDK](human-in-the-loop-openai-agents-sdk.md), [Pydantic AI](human-in-the-loop-pydantic-ai.md), [Claude Agent SDK](human-approval-claude-agent-sdk.md).
