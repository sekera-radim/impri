# Human Approval for Refunds Issued by an AI Agent

Human approval for refunds issued by an AI agent: let small ones through by rule, send the rest to a person, and make sure no refund is paid twice.

Give the agent a tool that only asks for a refund. A small first refund is approved by a rule, anything else waits for a person, and a separate script that holds the Stripe key pays. Below are both scripts, the rule, and what happened when we retried a payment a day later.

---

## Who asks before the refund is paid?

| How the agent refunds | What asks a person |
|---|---|
| [Stripe's MCP server](https://docs.stripe.com/mcp) | "Create a refund" is marked "Human confirmation": someone approves it in the Stripe Dashboard within 24 hours, then the agent has to retry |
| [Intercom Fin](https://www.intercom.com/help/en/articles/14468561-human-in-the-loop-approvals-using-ask-teammate-in-procedures) | A "Loop in teammate / agent" step, if you put one in the procedure; answered in the Intercom inbox or Slack |
| Stripe's API with your own key | Nothing. A [restricted key](https://docs.stripe.com/keys/restricted-api-keys) grants read or write per resource; its documentation describes no limit by amount |

Vendor documentation, read on 2026-12-29. If one of the first two fits your setup, use it. The rest of this page is for an agent of your own that calls the API.

---

## The agent's tool asks, it doesn't pay

The amounts on the card come from Stripe, not from the model. The Stripe key here is read-only, and the Impri key has the `propose` scope, which cannot approve ([API keys](api-keys.md)).

```python
# request_refund.py: the agent's refund tool. STRIPE_READ_KEY may read charges, nothing else.
import os

import httpx
import stripe

shop = stripe.StripeClient(os.environ["STRIPE_READ_KEY"])
impri = httpx.Client(base_url=os.environ.get("IMPRI_URL", "https://api.impri.dev"), timeout=15,
                     headers={"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"})


def request_refund(ticket: str, customer_id: str, charge_id: str, amount_cents: int, reason: str) -> str:
    """ticket and customer_id come from your helpdesk session; the model fills in the rest."""
    charge = shop.v1.charges.retrieve(charge_id)
    left = charge.amount_captured - charge.amount_refunded
    # The card and the $20 rule count in dollars: change both for another currency.
    if charge.customer != customer_id or charge.currency != "usd" or charge.disputed:
        return "This charge can't be refunded here. Hand the ticket to a person."
    if type(amount_cents) is not int or not 0 < amount_cents <= left:
        return f"At most {left} cents can be refunded on this charge."
    card = impri.post("/v1/actions", json={
        "kind": "payment.refund",
        "title": f"Refund ${amount_cents / 100:.2f} of ${charge.amount_captured / 100:.2f}, ticket {ticket}",
        "preview": {"format": "plain", "body":
                    f"Charge {charge_id}: paid ${charge.amount_captured / 100:.2f}, "
                    f"already refunded ${charge.amount_refunded / 100:.2f}\n\nThe agent's reason: {reason}"},
        "payload": {"charge_id": charge_id, "amount_cents": amount_cents,
                    "already_refunded_cents": charge.amount_refunded},
        "editable": ["payload.amount_cents"],
        "idempotency_key": f"refund/{ticket}/{charge_id}",
        "expires_in": 24 * 3600,
        "undo": "None through the API: the customer would have to be charged again",
    }).raise_for_status().json()
    return f"Refund request {card['id']} is {card['status']}."
```

The customer check matters as much as the approval: without it, a customer who pastes somebody else's charge id gets a card that looks fine. The idempotency key gives one card per ticket and charge, so an agent that hears "rejected" can't ask again with a smaller amount. A card that expired or failed isn't reopened either: a person finishes that ticket.

---

## Approve small refunds automatically

Create this [rule](rules.md) once, with an admin key that the agent never sees:

```bash
curl -sS --fail-with-body https://api.impri.dev/v1/rules \
  -H "Authorization: Bearer $IMPRI_ADMIN_KEY" -H "Content-Type: application/json" -d '{
  "name": "First refund on a charge, up to $20",
  "kind_pattern": "payment.refund",
  "payload_conditions": [
    {"path": "amount_cents", "op": "lte", "value": 2000},
    {"path": "already_refunded_cents", "op": "eq", "value": 0}
  ],
  "rule_action": "auto_approve"
}'
```

The second condition stops the obvious way around a limit: asking for $60 as four times $15. Once one refund on a charge is paid, the next one goes to a person, whatever its size. The rule looks at one card at a time, so it can't cap refunds per customer or per day; count those in `request_refund` if you need to.

---

## A separate script pays

```python
# pay_refunds.py: run every minute by cron. The only place that has STRIPE_WRITE_KEY.
import os

import httpx
import stripe

shop = stripe.StripeClient(os.environ["STRIPE_WRITE_KEY"])
impri = httpx.Client(base_url=os.environ.get("IMPRI_URL", "https://api.impri.dev"), timeout=15,
                     headers={"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"})


def pay(card: dict) -> tuple[str, str]:
    order = card["payload"]
    for refund in shop.v1.refunds.list({"charge": order["charge_id"]}).auto_paging_iter():
        if refund.metadata and refund.metadata.to_dict().get("impri_card") == card["id"]:
            return "executed", f"already paid as {refund.id}"  # an earlier run died before reporting
    charge = shop.v1.charges.retrieve(order["charge_id"])
    if charge.disputed:
        return "execute_failed", "the customer has disputed the charge"
    if charge.amount_refunded != order["already_refunded_cents"]:
        return "execute_failed", "another refund was paid on this charge since the request"
    try:
        refund = shop.v1.refunds.create(
            {"charge": order["charge_id"], "amount": order["amount_cents"], "metadata": {"impri_card": card["id"]}},
            {"idempotency_key": card["id"]})
    except stripe.InvalidRequestError as error:  # for example more than is left on the charge
        return "execute_failed", f"Stripe refused: {error.code}"
    return "executed", refund.id


cards = impri.get("/v1/actions", params={"status": "approved", "kind": "payment.refund", "limit": 100})
for card in cards.raise_for_status().json()["items"]:
    try:
        status, detail = pay(card)
        impri.post(f"/v1/actions/{card['id']}/result",
                   json={"status": status, "detail": detail, "payload": {"detail": detail}}).raise_for_status()
    except (stripe.StripeError, httpx.HTTPError) as error:  # the card stays approved for the next run
        print(card["id"], "not finished:", error)
        continue
    print(card["id"], status, detail)
```

A reviewer can change the amount in the inbox before approving; the script pays the amount in the card's `payload`.

---

## Why isn't Stripe's idempotency key enough?

Because it is temporary. Stripe [removes keys](https://docs.stripe.com/api/idempotent_requests) "after they're at least 24 hours old" and then treats the same request as new. Stripe won't refund more than the charge, so a full refund can't go out twice. A partial one can.

We ran the scripts against a local Impri server and a stand-in for Stripe that follows its documented rules, on 2026-12-29. No real Stripe account was used. "Key only" is the same script without the two checks before `refunds.create`.

| Case | With the checks | Key only |
|---|---|---|
| $40 of $84 paid, the script died before reporting, next run an hour later | One refund | One refund |
| The same, next run 25 hours later | One refund, "already paid as re_8" | **Two refunds, $80** |
| Two $15 requests on one charge, both approved by the rule before either was paid | One refund, the other card fails | **Two refunds** |

The other cases, with the checks:

| Case | Paid | Card afterwards |
|---|---|---|
| Waiting, rejected or expired | Nothing | pending, rejected, expired |
| Reviewer lowered $84 to $40 | $40 | executed |
| Reviewer typed more than was paid | Nothing, Stripe's rule refuses it | execute_failed |
| Customer disputed the charge after the approval | Nothing | execute_failed |
| A colleague refunded part of it in the Dashboard first | Nothing | execute_failed |
| Stripe took the refund, but the answer was lost | Once; the next run finds it | executed |
| Stripe answered 500 | Nothing for a day, then once | approved, then executed |
| Agent tried to approve its own card, or to create a rule | Nothing | 403 |

The 500 row is Stripe's rule too: a retry with the same key returns the saved response, "including `500` errors". If a customer can't wait, look at the charge in the Dashboard before you pay by hand.

---

## What this does not do

- Impri holds the card and the decision. It doesn't know your refund policy or call Stripe.
- The gate holds only while `STRIPE_WRITE_KEY` stays out of the agent's reach. Run `pay_refunds.py` as another user or on another host, one copy at a time.
- A chargeback is not a refund. Leave disputed charges to the people who answer disputes.

Using a framework? The same flow runs in [the Vercel AI SDK with `toolApproval`](human-approval-vercel-ai-sdk.md), and [with Auth0](human-in-the-loop-approvals-with-auth0.md) the customer id comes from the verified token. Reviewers can also [decide from Slack](approve-ai-agent-actions-from-slack.md). Discount codes are covered in [e-commerce discounts](human-in-the-loop-for-ai-in-ecommerce.md).

To try it, [create a free Impri account](https://app.impri.dev/?signup=1), make a `propose` key and run it against a Stripe sandbox, or [host Impri yourself](self-hosting.md).
