# Human-in-the-Loop for the OpenAI Agents SDK

The OpenAI Agents SDK pauses a run before any tool marked needs_approval. Send each pause to an Impri inbox, save the run, and let one worker resume it.

*Updated 2026-12-31. Tested with `openai-agents` 0.30.0 (Python), plus 0.24.0 and 0.29.0 for upgrades, against a self-hosted Impri server.*

## What the SDK does, and what it leaves to you

The SDK has human-in-the-loop built in ([official guide](https://openai.github.io/openai-agents-python/human_in_the_loop/)):

1. `@function_tool(needs_approval=True)` stops the run before that tool executes. `Runner.run` returns with `result.interruptions`, one item per paused call, each with `name`, `arguments` (a JSON string) and `call_id`.
2. `state = result.to_state()`, then `state.approve(item)` or `state.reject(item, rejection_message="...")`, then `Runner.run(agent, state)` continues. The model reads the rejection message. Leave `always_approve` off: it would also approve this agent's later calls of that tool.
3. `state.to_string()` and `RunState.from_string(agent, text)` let a different process resume the run, hours later.
4. `needs_approval` also takes an async function `(run_context, params, call_id) -> bool`, so only some calls pause.

It leaves to you who is asked and where, what happens when nobody answers, a record of who approved what, edits, and making sure only one worker resumes a saved run (the docs ask for an atomic claim in your storage). Impri covers the people side: each pause becomes a card in the inbox, with notifications to the project's Slack, Discord, Telegram, ntfy, email or webhook channels; it expires if nobody decides, the decision goes to the audit log, and the reviewer can edit the text before approving.

## The full example: an issue triage agent

`start` runs the agent until it pauses, creates one Impri card per paused call and saves the run. `resume` runs from a cron job or worker (or a webhook handler, if you add `callback_url`: see [Webhooks](webhooks.md)) and continues once every card is decided.

```
pip install openai-agents httpx
export OPENAI_API_KEY=...           # for the model
export IMPRI_API_KEY=...            # an Impri key with the "propose" scope
python triage.py start "Login breaks on Safari 17 for SSO users. CSV export hangs over 50 MB."
python triage.py resume <run id>    # later, as often as you like
```

A `propose` key opens cards, reads them and reports results, but [can't approve](api-keys.md).

```python
import asyncio
import json
import os
import sys
import uuid
from importlib.metadata import version
from pathlib import Path

import httpx
from agents import Agent, RunState, Runner, UserError, function_tool
from agents.tool_context import ToolContext

IMPRI = httpx.Client(
    base_url=os.environ.get("IMPRI_BASE_URL", "https://api.impri.dev"),
    headers={"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"},
    timeout=10,
)
RUNS = Path("runs")  # paused runs; use your database in production
SDK = version("openai-agents")


def open_issue(repository: str, title: str, body: str) -> str:
    raise NotImplementedError("your GitHub API call; return the issue URL")


@function_tool(needs_approval=True)
def create_github_issue(
    ctx: ToolContext[dict], repository: str, title: str, body: str
) -> str:
    """Open a GitHub issue in the given repository."""
    action_id = ctx.context["impri"][ctx.tool_call_id]
    decision = IMPRI.get(f"/v1/actions/{action_id}").json()["decision"]
    body = decision["final_preview"]["body"]  # the text as the reviewer left it
    try:
        url = open_issue(repository, title, body)
    except Exception as exc:
        IMPRI.post(f"/v1/actions/{action_id}/result",
                   json={"status": "execute_failed", "detail": str(exc)[:500]})
        raise
    IMPRI.post(f"/v1/actions/{action_id}/result",
               json={"status": "executed", "detail": url})
    return f"Created {url}"


agent = Agent(
    name="Issue triage",
    instructions="Turn each actionable bug in the message into one GitHub issue.",
    tools=[create_github_issue],
)


def park_or_finish(run_id: str, result) -> None:
    """Send each paused tool call to Impri and save the run, or finish."""
    saved, claimed = RUNS / f"{run_id}.json", RUNS / f"{run_id}.claimed"
    if not result.interruptions:
        claimed.unlink(missing_ok=True)
        print(result.final_output)
        return
    actions = result.context_wrapper.context["impri"]
    for item in result.interruptions:
        args = json.loads(item.arguments or "{}")
        r = IMPRI.post("/v1/actions", json={
            "kind": "github.issue.create",
            "title": f"New issue in {args['repository']}: {args['title']}",
            "preview": {"format": "markdown", "body": args["body"]},
            "editable": ["preview.body"],
            "idempotency_key": f"{run_id}/{item.call_id}",  # a retry reuses the card
            "expires_in": 24 * 3600,
        })
        r.raise_for_status()
        actions[item.call_id] = r.json()["id"]
    RUNS.mkdir(exist_ok=True)
    state = result.to_state()
    tmp = RUNS / f"{run_id}.tmp"
    tmp.write_text(json.dumps(
        {"sdk": SDK, "state": state.to_string(), "actions": actions}))
    tmp.replace(claimed)  # the claim now holds the new state...
    claimed.rename(saved)  # ...and is released: never two copies of a run
    print(f"waiting for approval: {run_id}")


async def start(message: str) -> None:
    run_id = uuid.uuid4().hex
    result = await Runner.run(agent, message, context={"impri": {}})
    park_or_finish(run_id, result)


async def resume(run_id: str) -> None:
    saved, claimed = RUNS / f"{run_id}.json", RUNS / f"{run_id}.claimed"
    try:
        saved.rename(claimed)  # atomic: one worker gets the run, the others stop
    except FileNotFoundError:
        return  # another worker has it, or it already finished
    record = json.loads(claimed.read_text())
    try:
        state = await RunState.from_string(agent, record["state"])
    except UserError as exc:
        if "schema version is not supported" not in str(exc):
            raise  # a broken record stays claimed for a person to look at
        claimed.rename(saved)  # saved by a newer SDK: leave it to an upgraded worker
        print(f"{run_id}: saved by openai-agents {record['sdk']}, this worker has {SDK}")
        return
    for item in state.get_interruptions():
        status = IMPRI.get(f"/v1/actions/{record['actions'][item.call_id]}").json()["status"]
        if status == "pending":
            claimed.rename(saved)  # nobody has decided yet: try again later
            return
        if status == "approved":
            state.approve(item)
        elif status == "executed":  # it ran before a crash: never run it twice
            state.reject(item, rejection_message="Already opened. Do not open it again.")
        else:  # rejected, expired or execute_failed
            state.reject(item, rejection_message=(
                f"The issue was {status} in Impri. Do not open it again."))
    park_or_finish(run_id, await Runner.run(agent, state))


if __name__ == "__main__":
    command, arg = sys.argv[1], sys.argv[2]
    asyncio.run(start(arg) if command == "start" else resume(arg))
```

## How the pieces fit

**One worker per run.** `resume` renames `<run id>.json` to `<run id>.claimed` before reading it. The rename is atomic on one filesystem, so when a cron tick and a webhook arrive together, one worker gets the run and the other returns. Without the claim, two workers resumed the same approved run and opened every issue twice. In a database, claim with an `UPDATE` that sets the owner only where none is set.

**One card per call.** The `idempotency_key` is the run id plus the `call_id`, so a retried POST returns the existing card. Impri keeps a key for the life of the project, and call ids come from the model: with `ScriptedModel`, which reuses them across runs, a key of the call id alone gave a new run an old, already `executed` card.

**The run waits on disk** with its action ids and the SDK version that wrote it. The SDK restores a dict context, so the tool finds its card in the new process.

**Each decision maps to the SDK.** `pending`: put the run back. `approved`: `state.approve(item)`. `rejected`, `expired` or `execute_failed`: `state.reject(...)` with a message telling the model not to retry. Cards here expire after 24 hours (`expires_in` takes 300 seconds to 30 days). `executed` means the tool ran but the process died before saving the run; "Already opened" keeps it from running twice.

**Edits survive approval.** With `editable: ["preview.body"]` the reviewer can rewrite the issue body; the tool posts `decision.final_preview.body`, not the model's draft. If GitHub fails, the card becomes `execute_failed` and the model gets the SDK's generic tool error.

**A crash in `resume`, or a record the SDK can't read, leaves the run claimed**, and no worker picks it up by itself. Check its cards before renaming it back to `.json`: an `approved` one may have opened its issue without reporting it, so look in GitHub first. The SDK's guide says it plainly: approval "does not guarantee exactly-once execution". A crash in `start` before the save loses the run instead: its cards stay in the inbox, but nothing acts on them.

## Upgrading the SDK while approvals wait

A card can wait a day, and a deploy can land in between. 0.30.0 saved our run as RunState schema 1.26; 0.24.0 refused it ("Run state schema version is not supported", it reads up to 1.21), 0.29.0 read it, and 0.30.0 read runs saved by 0.24.0. Upgrade the workers that resume before the ones that start runs, and don't roll back below a version that has saved runs. In the example an older worker puts the run back and prints which version saved it. Some features need a schema 1.29 reader ([versioning notes](https://openai.github.io/openai-agents-python/human_in_the_loop/#versioning-pending-tasks)).

## What we verified

On 2026-12-31, in separate processes, with the SDK's `ScriptedModel` in place of the model and a stub for GitHub:

| Case | Result |
|---|---|
| Two proposed issues | two cards; the `propose` key got 403 trying to approve |
| `resume` before any decision | nothing opened, run still saved |
| One approved with an edited body, one rejected | one issue, with the reviewer's text; the model read the rejection |
| GitHub fails | card `execute_failed`, no issue |
| Crash after the tool reported | run stays `.claimed`; renamed back, still one issue |
| Two workers resume at once | 2 issues for 2 approvals (4 without the claim) |
| A resumed run pauses for a new call | a new card; once approved, the second issue |
| A saved record that doesn't parse | `resume` raises, the run stays `.claimed` |
| Saved by 0.30.0, picked up by 0.24.0, then 0.30.0 | 0.24.0 put it back, 0.30.0 opened the issue |
| Saved by 0.24.0, resumed by 0.30.0 | issue opened |

## Keep the snapshot on your server

`RunState.from_string` doesn't authenticate the snapshot, which holds approvals and pending tool calls, so never accept saved state from a browser or other client. Here only the decision comes from outside, read from Impri's API with your key.

## When a blocking gate in the tool is enough

If someone answers within minutes and the process stays up (a local CLI agent), the tool can post the card and poll `GET /v1/actions/{id}` itself. A restart or deploy loses that wait; anything longer needs pause and resume.

## Next step

Create a free project on [Impri Cloud](https://app.impri.dev/?signup=1), make a `propose` key, put it in `IMPRI_API_KEY` and run `triage.py start`; the first card shows up in your inbox. Prefer your own server? Follow [self-hosting](self-hosting.md) and set `IMPRI_BASE_URL`. In TypeScript, the same flow with `needsApproval` is in [Human approval for OpenAI AgentKit](human-approval-for-openai-agentkit.md).
