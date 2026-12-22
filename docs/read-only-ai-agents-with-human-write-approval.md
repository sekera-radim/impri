# Read-Only AI Agents With Human Approval for Writes

Run a read-only AI agent whose writes need human approval: database grants it can't undo, a propose tool, and an executor that applies each approved write once.

A read-only agent with human write approval holds read credentials only. Every write it wants becomes a card a person approves, and a separate executor, which holds the write credentials and no model, applies each approved card exactly once. The boundary is the credential: a prompt rule or a read-only session setting can be talked or `SET` around.

---

## Read-only is a grant, not a setting

In PostgreSQL that means a login that has `SELECT` on the columns the agent needs and nothing else. The shortcut people reach for, `ALTER ROLE … SET default_transaction_read_only = on`, is a session default: in our run a plain `UPDATE` from such a login was refused, but the same login wrote three times, after `SET default_transaction_read_only = off` as its own statement, inside `BEGIN READ WRITE`, and after `SET TRANSACTION READ WRITE`. A `statement_timeout` set on the role went the same way (`SET statement_timeout = 0`). The [Postgres docs](https://www.postgresql.org/docs/current/sql-set-transaction.html) describe read-only as a transaction mode, and `default_transaction_read_only` as the session's default for it.

```sql
-- The agent's login reads four columns of orders and nothing else.
CREATE ROLE agent_ro LOGIN PASSWORD 'change-me';
GRANT USAGE ON SCHEMA public TO agent_ro;
GRANT SELECT (id, status, total_cents, created_at) ON orders TO agent_ro;

-- One row per executed card, written in the same transaction as the change.
CREATE TABLE applied_actions (
  action_id  text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- The executor's login is the only one that can change an order's status.
CREATE ROLE executor_rw LOGIN PASSWORD 'change-me';
GRANT USAGE ON SCHEMA public TO executor_rw;
GRANT SELECT (id, status), UPDATE (status) ON orders TO executor_rw;
GRANT INSERT ON applied_actions TO executor_rw;
```

With these grants, `agent_ro` got "permission denied for table orders" for `SELECT *`, for the ungranted `customer_email` column and for `UPDATE`, also after switching the read-only default off. `CREATE TABLE` failed with "permission denied for schema public", and `SET ROLE executor_rw` was refused.

---

## Writes become cards, and an executor applies them

The agent gets one write tool, `propose_cancel`. It reads the order with the read-only login and opens an [Impri](how-to-add-human-approval-to-an-ai-agent.md) card. The executor runs outside the agent, picks up approved cards and runs one fixed statement per kind, so no SQL the model wrote ever runs with write rights. Impri never touches the database: it stores the card, notifies the reviewer and records who decided.

```python
import os

import httpx
import psycopg

IMPRI = os.environ.get("IMPRI_BASE_URL", "https://api.impri.dev")
KIND = "orders.cancel"


def call_impri(key: str, path: str, body: dict | None = None) -> httpx.Response:
    return httpx.request("POST" if body is not None else "GET", IMPRI + path, json=body,
                         headers={"Authorization": f"Bearer {key}"}, timeout=15)


def describe(p: dict) -> tuple[str, str]:
    # Built from the payload alone, so the executor can rebuild and compare it.
    title = f"Cancel order #{p['order_id']} ({p['total_cents'] / 100:.2f} EUR)"
    body = (f"Order #{p['order_id']}: '{p['expected_status']}' -> 'cancelled'\n"
            f"Agent's reason: {p['reason']}")
    return title, body


# Agent side: the agent_ro login and an Impri key with the `propose` scope.
def propose_cancel(order_id: int, reason: str) -> str:
    with psycopg.connect(os.environ["AGENT_RO_DSN"]) as db:
        row = db.execute("SELECT status, total_cents FROM orders WHERE id = %s",
                         (order_id,)).fetchone()
    if row is None:
        return f"There is no order {order_id}."
    p = {"order_id": order_id, "expected_status": row[0], "total_cents": row[1],
         "reason": reason}
    title, body = describe(p)
    r = call_impri(os.environ["IMPRI_AGENT_KEY"], "/v1/actions", {
        "kind": KIND, "title": title, "payload": p,
        "preview": {"format": "plain", "body": body},
        "idempotency_key": f"{KIND}:{order_id}",
    })
    r.raise_for_status()
    card = r.json()
    if card["status"] != "pending":
        return f"Cancelling order {order_id} was already {card['status']}."
    return f"Proposed ({card['id']}). Nothing changes until a person approves it."


# Executor: no model. The executor_rw login and an admin key (it reads the audit log).
CANCEL = ("UPDATE orders SET status = 'cancelled' "
          "WHERE id = %(order_id)s AND status = %(expected_status)s")


def run_one(admin: str, agent_key_id: str, card: dict) -> tuple[str, str]:
    r = call_impri(admin, f"/v1/audit?entity_id={card['id']}&type=action.approved")
    r.raise_for_status()
    approvals = r.json()["items"]
    if not approvals or approvals[0]["actor"] == agent_key_id:
        return "execute_failed", "not approved by a reviewer"
    if describe(card["payload"]) != (card["title"], card["preview"]["body"]):
        return "execute_failed", "the preview doesn't match the payload"
    try:
        with psycopg.connect(os.environ["EXECUTOR_RW_DSN"]) as db:
            db.execute("INSERT INTO applied_actions (action_id) VALUES (%s)", (card["id"],))
            if db.execute(CANCEL, card["payload"]).rowcount != 1:
                raise LookupError("the order changed after the proposal")
    except psycopg.errors.UniqueViolation:
        return "executed", "applied by an earlier pass"
    except LookupError as err:
        return "execute_failed", str(err)
    return "executed", "order cancelled"


def execute_approved(agent_key_id: str) -> None:
    admin = os.environ["IMPRI_EXECUTOR_KEY"]
    r = call_impri(admin, f"/v1/actions?status=approved&kind={KIND}&limit=100")
    r.raise_for_status()
    for card in r.json()["items"]:
        status, detail = run_one(admin, agent_key_id, card)
        r = call_impri(admin, f"/v1/actions/{card['id']}/result",
                       {"status": status, "detail": detail})
        if r.status_code != 409:  # 409: another executor reported this card first
            r.raise_for_status()
```

`agent_key_id` is the `id` that `POST /v1/keys` returned for the agent's key ([API keys](api-keys.md)).

---

## What each check stopped in our run

- **Its own approval.** In our run the agent's key had the `actions` scope, which can decide cards too: it approved its own card (200). The executor read the [audit log](audit-log.md), saw the agent's key as the approver and reported `execute_failed`; the order stayed paid. A `propose` key closes this: the API refuses its decisions with `403`. Stricter still: accept only your reviewers' key ids. More on this in [stopping prompt injection from executing actions](prevent-prompt-injection-from-executing-actions.md).
- **A preview that lies.** Anything holding the agent's key can open a card whose preview says order #3 while its payload says #4. A reviewer approved one; the executor rebuilt the preview from the payload, found a mismatch and changed nothing.
- **A stale approval.** The order shipped between proposal and approval: `rowcount` was 0, the transaction rolled back, and the card became `execute_failed`.
- **Writing twice.** We cut the connection after the commit, before the report: the card stayed `approved`, the next pass hit the `applied_actions` key and reported `executed`. Two executors started on the same card at the same moment: one cancelled the order, the other hit the key and got 409 on its report. One write each time.
- **Asking again.** The idempotency key gives one card per order: after a rejection, `propose_cancel` returned "already rejected" instead of opening a new card.

---

## Read-only credentials beyond the database

| System | Read-only credential | Watch out |
|---|---|---|
| PostgreSQL | `GRANT SELECT` on tables or columns ([docs](https://www.postgresql.org/docs/current/sql-grant.html)) | `pg_read_all_data` reads every table, view and sequence |
| GitHub | Fine-grained token, Contents: Read-only ([docs](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)) | Opening a pull request needs Pull requests: write |
| Google Sheets | Scope `spreadsheets.readonly` ([docs](https://developers.google.com/workspace/sheets/api/scopes)) | Reads all of the user's spreadsheets |
| Stripe | Restricted key with Read per resource ([docs](https://docs.stripe.com/keys/restricted-api-keys)) | Every resource starts at None |
| AWS | Managed policy `ViewOnlyAccess` ([docs](https://docs.aws.amazon.com/aws-managed-policy/latest/reference/ViewOnlyAccess.html)) | `ReadOnlyAccess` can read data, e.g. `s3:Get*` |

Vendor pages checked on 2026-12-06. The write side of each lives only in the executor.

---

## What we ran

On 2026-12-06: PostgreSQL 18.6 in Docker, Python 3.12 with psycopg 3.3.9 and httpx 0.29.0, and a local Impri server built from the repository. A script called the two functions above in place of a model (the agent's side is the same with any framework), and a reviewer key made the decisions through the API the inbox uses. Nine cards and 19 permission probes; every result above is what we observed.

---

## Next step

[Self-host Impri](self-hosting.md) next to your database (`docker compose up`; the first admin key is in the server log) or [start free on Impri Cloud](https://app.impri.dev/?signup=1). Create a `propose` key for the agent and an admin key for the executor, call `propose_cancel` once, and the card appears in your inbox. The pattern behind it: [propose, approve, execute](the-propose-approve-execute-pattern.md); when the agent writes SQL itself, see [gating database writes from an AI agent](approve-database-writes-from-an-ai-agent.md).
