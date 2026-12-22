# Human-in-the-Loop Approvals With Auth0 for AI Agents

Auth0 for AI Agents asks the user to approve an agent's action on their phone (CIBA, Guardian push). What it covers, its limits, and when a team approval fits.

Yes, Auth0 has a human-in-the-loop step, for one kind of approval. Auth0 for AI Agents, generally available since November 2025, includes **Asynchronous Authorization**, which Auth0 builds on CIBA (OpenID Client-Initiated Backchannel Authentication). The agent asks Auth0 for a token, Auth0 asks the one user named in the request to approve, and the agent gets access and ID tokens if that user says yes. It answers "may this agent act on my account?", asked of the account holder. When someone else has to decide (a teammate, the on-call engineer, a manager), you need a different tool.

---

## What Auth0's asynchronous authorization does

Read on auth0.com on 2026-12-07 ([CIBA flow](https://auth0.com/docs/get-started/authentication-and-authorization-flow/client-initiated-backchannel-authentication-flow), [API reference](https://auth0.com/docs/api/authentication/login/start-back-channel-login), [channels](https://auth0.com/docs/get-started/applications/configure-client-initiated-backchannel-authentication), [pricing](https://auth0.com/pricing)):

| | Auth0 asynchronous authorization |
|---|---|
| Who approves | The user named in `login_hint` (`iss_sub` format: issuer plus user ID). Every request needs a fresh approve or decline; earlier grants are not reused. |
| What they see | `binding_message`: required, up to 64 characters, letters, digits and `+-_.,:#` only. Optionally a Rich Authorization Request (`authorization_details`). |
| Channel | Guardian push when `requested_expiry` is 300 s or less (the user needs an enrolled device, and the request fails without MFA set up on the tenant). Email for 301–259,200 s (72 h): a paid add-on you switch on. The API reference itself still lists `requested_expiry` as 1–300. |
| What the agent gets | It polls `/oauth/token` with `grant_type=urn:openid:params:grant-type:ciba`, about every five seconds: `authorization_pending`, `slow_down`, then tokens, or `access_denied`, which covers both "declined" and "expired". |
| Record | Tenant log events `ciba_start_succeeded`, `ciba_start_failed`, `ciba_exchange_succeeded`, `ciba_exchange_failed`. |
| Limits and plan | 500 requests a minute and 5,000 pending per tenant. CIBA is not on the Free plan: an add-on on Essentials and Professional, included on Enterprise. |

You rarely call those endpoints by hand. Auth0's SDKs wrap a tool: `withAsyncAuthorization({ userID, bindingMessage, scopes, audience, … })` in `@auth0/ai-langchain` and `@auth0/ai-vercel`, `with_async_authorization` in the Python `auth0-ai-langchain`. By default the wrapper interrupts the agent run while the user decides; the `'block'` mode waits inline, which Auth0's guide calls "only useful during development".

---

## Where it stops

Guardian fits when the person approving owns the account the agent touches: book on my calendar, pay from my card. It does not fit when:

- **Someone else decides.** A refund comes out of your company's balance, not the customer's. A deploy, a bulk email or a database write belongs to your team. CIBA sends the request only to the user it names, and asking a customer to approve their own refund isn't an approval.
- **The reviewer needs to read or change what will happen.** 64 characters fits "Refund 49.00 EUR on INV-1042". It does not fit an email draft, and the user can approve or decline, not edit.
- **The decision can wait longer than 72 hours, or belongs in Slack** next to the people who make it.
- **You don't run Auth0,** or you are on its Free plan.

That second kind of approval is what [Impri](how-to-add-human-approval-to-an-ai-agent.md) does: the agent opens a card, a person on your team decides in the inbox or from [Slack](slack-approval.md) (an allow-list of up to 50 approvers); in the inbox they can also edit the fields you mark as editable. The card can wait from 5 minutes to 30 days. Impri never runs the action itself.

---

## Using both: the Auth0 user goes on the team's card

A support agent in your app talks to a customer who signed in with Auth0 and asks for a refund. Auth0 says who the customer is; your support team decides. The tool takes the customer from the access token your API already verified, never from the model's arguments, so a prompt can't open a card in another customer's name.

```python
import os
from decimal import Decimal, InvalidOperation

import httpx

IMPRI = os.environ.get("IMPRI_BASE_URL", "https://api.impri.dev")
HEADERS = {"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"}


def propose_refund(claims: dict, invoice_id: str, amount_eur: str, reason: str) -> dict:
    """The agent's refund tool. `claims` is the Auth0 access token your API verified."""
    customer = claims["sub"]  # e.g. "auth0|6571f0c2a1b9"
    r = httpx.post(f"{IMPRI}/v1/actions", headers=HEADERS, timeout=15, json={
        "kind": "billing.refund",
        "title": f"Refund {amount_eur} EUR on {invoice_id}",
        "preview": {"format": "markdown",
                    "body": f"Customer `{customer}`, invoice {invoice_id}\n\nAgent's reason: {reason}"},
        "payload": {"customer_sub": customer, "invoice_id": invoice_id, "amount_eur": amount_eur},
        "editable": ["payload.amount_eur"],
        "idempotency_key": f"refund:{customer}:{invoice_id}",
        "expires_in": 24 * 3600,
    })
    r.raise_for_status()
    card = r.json()
    return {"card": card["id"], "status": card["status"]}


def apply_refund(card_id: str, invoices: dict, refund) -> str:
    """Runs outside the agent: from the decision webhook or a cron."""
    r = httpx.get(f"{IMPRI}/v1/actions/{card_id}", headers=HEADERS, timeout=15)
    r.raise_for_status()
    card = r.json()
    if card["status"] != "approved":
        return card["status"]
    p = card["payload"]  # carries the reviewer's edit
    invoice = invoices.get(p["invoice_id"])
    try:
        amount = Decimal(p["amount_eur"])
    except InvalidOperation:
        amount = Decimal("NaN")
    if (invoice is None or invoice["customer_sub"] != p["customer_sub"]
            or not amount.is_finite() or not 0 < amount <= invoice["paid_eur"]):
        result = {"status": "execute_failed", "detail": "owner or amount check failed"}
    else:
        refund_id = refund(invoice, amount, idempotency_key=card_id)
        result = {"status": "executed", "payload": {"refund_id": refund_id}}
    r = httpx.post(f"{IMPRI}/v1/actions/{card_id}/result", headers=HEADERS, timeout=15, json=result)
    if r.status_code == 409:  # another executor reported first
        return "already " + r.json()["current_status"]
    r.raise_for_status()
    return result["status"]
```

What the run showed:

- **The same request twice opens one card.** The idempotency key ties it to the customer and invoice, so a retry or a second model turn gets the existing card back.
- **The reviewer's edit is what runs.** Cutting the amount from 49.00 to 20.00 in the inbox changed `payload.amount_eur`, and the executor refunded 20.00. The inbox edits fields as text, so the executor parses and bounds-checks the amount: edits of `ten` and of `500.00` on a 10.00 invoice ended as `execute_failed`.
- **The ownership check holds after approval.** An approved card for an invoice that belongs to another customer ended as `execute_failed` with no refund.
- **Two executors, one refund.** Both saw the card approved. The card ID is the idempotency key of the refund call, so the payment side made one refund, and the second report got `409` ("already executed").
- **A rejected card does nothing.** The executor returned `rejected` and made no call.

Keep the Impri key inside the tool and give it the `propose` scope: a key with the `actions` scope can also decide cards. The model gets `propose_refund`, never the key or a generic HTTP tool. More on where that line sits: [trust boundaries for AI agents](trust-boundaries-for-ai-agents.md).

---

## What we ran

On 2026-12-07: Python 3.12 with httpx and a local Impri server built from the repository. A script called the two functions in place of a model and used a stand-in payment function that returns the same refund for the same idempotency key, as payment APIs such as [Stripe's](https://docs.stripe.com/api/idempotent_requests) do. A reviewer key made the decisions through the API the inbox uses. We did not run the Auth0 side: no Auth0 tenant was used, and everything about Auth0 above comes from its documentation on the date given.

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1) or [self-host it](self-hosting.md), create a `propose` key for the tool, and call `propose_refund` once: the card shows up in your inbox. Point the [decision webhook](webhooks.md) at the executor, and keep Auth0 for the approvals that belong to the account holder.
