# AutoGen Human-in-the-Loop: Approve Code Before It Runs

AutoGen calls `approval_func` before `CodeExecutorAgent` runs any code. Make it open an Impri card and wait, and the code runs only after a person approves it.

---

## How AutoGen stops for a human

In AutoGen AgentChat (the `autogen-agentchat` package, 0.7.5), the hook for human approval is `approval_func` on `CodeExecutorAgent`: AutoGen calls it with the code the model wrote, before anything runs, and runs the code only if it returns `approved=True`. Make the function async, open an Impri card in it and wait for the decision, and nothing executes until a person approves it. AutoGen has three ways to bring a person in, and they stop different things:

| Option | What it stops | Where it waits |
|---|---|---|
| `UserProxyAgent` in the team | The conversation, at the proxy's turn | `input()` on the console, by default |
| `max_turns`, `HandoffTermination` | The whole run: it ends, and you start it again with the person's reply | Nowhere: your code decides when to call `team.run()` again |
| `CodeExecutorAgent(approval_func=...)` | One code execution, before it starts | Wherever your function waits: here, an Impri card |

Only the third one sits between generated code and your machine, so it is the one to gate. Two things to know first. Microsoft has archived AutoGen: its README (read 2026-12-03) points new users to [Microsoft Agent Framework](human-in-the-loop-microsoft-agent-framework.md), and 0.7.5 of 2025-09-30 is still the latest release on PyPI. And if your imports read `from autogen import ConversableAgent`, you are on AutoGen 0.2 or its fork AG2, which pause through `human_input_mode` instead: this page is about `autogen-agentchat`.

## The approval function

`ApprovalRequest` carries `code` (all code blocks of the model's message, joined into one string) and `context`; `ApprovalResponse` has `approved` and `reason`. The function below turns each request into one Impri card and waits until it is decided:

```python
import asyncio
import hashlib
import os

import httpx
from autogen_agentchat.agents import ApprovalRequest, ApprovalResponse
from autogen_core import CancellationToken
from autogen_core.code_executor import CodeBlock
from autogen_ext.code_executors.local import CommandLineCodeResult, LocalCommandLineCodeExecutor

IMPRI_URL = os.environ.get("IMPRI_URL", "https://api.impri.dev")
HEADERS = {"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"}


def fingerprint(code: str) -> str:
    return hashlib.sha256(code.encode()).hexdigest()


class ImpriCodeGate:
    """approval_func for CodeExecutorAgent: one Impri card per proposal."""

    def __init__(self, task: str, expires_in: int = 1800):
        self.task = task  # request.context is empty when the runner has no model client
        self.expires_in = expires_in
        self.approved: dict[str, str] = {}  # code fingerprint -> action id

    async def approve(self, request: ApprovalRequest) -> ApprovalResponse:
        async with httpx.AsyncClient(base_url=IMPRI_URL, headers=HEADERS) as http:
            created = await http.post("/v1/actions", json={
                "kind": "code.execute",
                "title": f"Run agent code: {self.task[:80]}",
                "preview": {"format": "markdown", "body": request.code},
                "payload": {"task": self.task},
                "expires_in": self.expires_in,
                "idempotent": False,
            })
            created.raise_for_status()
            action_id = created.json()["id"]
            while True:
                polled = await http.get(f"/v1/actions/{action_id}")
                polled.raise_for_status()
                status = polled.json()["status"]
                if status != "pending":
                    break
                await asyncio.sleep(5)
        if status == "approved":
            self.approved[fingerprint(request.code)] = action_id
            return ApprovalResponse(approved=True, reason=f"Approved in Impri ({action_id})")
        return ApprovalResponse(
            approved=False,
            reason=f"Impri card {action_id} was {status}. Do not run this code again unchanged.",
        )


class ReportingExecutor(LocalCommandLineCodeExecutor):
    """Runs only code the gate approved, once, and reports the outcome on its card."""

    def __init__(self, gate: ImpriCodeGate, **kwargs):
        super().__init__(**kwargs)
        self.gate = gate

    async def execute_code_blocks(
        self, code_blocks: list[CodeBlock], cancellation_token: CancellationToken
    ) -> CommandLineCodeResult:
        # The same string CodeExecutorAgent showed the approval_func (autogen-agentchat 0.7.5).
        code = "\n\n".join(f"```{b.language}\n{b.code}\n```" for b in code_blocks)
        action_id = self.gate.approved.pop(fingerprint(code), None)
        if action_id is None:
            return CommandLineCodeResult(exit_code=1, output="Refused: no approved Impri card for this code.", code_file=None)
        result = await super().execute_code_blocks(code_blocks, cancellation_token)
        async with httpx.AsyncClient(base_url=IMPRI_URL, headers=HEADERS) as http:
            await http.post(f"/v1/actions/{action_id}/result", json={
                "status": "executed" if result.exit_code == 0 else "execute_failed",
                "detail": result.output[-2000:],
            })
        return result
```

What we measured in our runs, with the code exactly as above:

- **One card per message.** A reply with two `sh` blocks produced one card showing both, and one approval ran both.
- **`request.context` was empty** (length 0 in every run). A `CodeExecutorAgent` without a model client never adds the conversation to its context, so the card shows the task you pass in, not the chat.
- **Yes or no, never edit.** `ApprovalResponse` can't change the code, so the card has no editable field: what runs is what the model wrote. A reviewer who wants different code rejects it, and the writer agent reads the reason.
- **Async on purpose.** AutoGen calls a plain (sync) `approval_func` directly on the event loop, so a sync function that polls would freeze the whole team while it waits.

`ReportingExecutor` is the second half. It runs a block only if the gate approved exactly that code, uses each approval once (`pop`), and reports `executed` or `execute_failed` on the card, so the inbox shows what happened after the yes. The string it rebuilds is the one AutoGen 0.7.5 hands to `approval_func`: if a later version formats it differently, the executor refuses everything rather than run unapproved code.

Build the team in code. `approval_func` can't be serialized: `dump_component()` on the agent raised `ValueError`, and a `CodeExecutorAgent` loaded from a component config has no `approval_func` at all. In our run, such an agent executed an `echo` without asking; AutoGen only emits a `UserWarning` when it creates a runner without one.

## Wire it into a team

A writer agent proposes `sh` blocks, the runner executes them through the gate:

```python
import asyncio

from autogen_agentchat.agents import AssistantAgent, CodeExecutorAgent
from autogen_agentchat.conditions import MaxMessageTermination, TextMentionTermination
from autogen_agentchat.teams import RoundRobinGroupChat
from autogen_ext.models.openai import OpenAIChatCompletionClient

from impri_gate import ImpriCodeGate, ReportingExecutor

TASK = "Delete archives in ./artifacts older than 7 days and show the space left."


async def main() -> None:
    gate = ImpriCodeGate(TASK)
    writer = AssistantAgent(
        "writer",
        model_client=OpenAIChatCompletionClient(model="gpt-5-mini"),
        system_message="Solve the task with sh code blocks. Reply TERMINATE when it is done or refused.",
    )
    runner = CodeExecutorAgent(
        "runner",
        code_executor=ReportingExecutor(gate, work_dir="workspace"),
        approval_func=gate.approve,
    )
    team = RoundRobinGroupChat(
        [writer, runner],
        termination_condition=TextMentionTermination("TERMINATE") | MaxMessageTermination(8),
    )
    result = await team.run(task=TASK)
    for message in result.messages:
        print(f"{message.source}: {message.to_text()[:300]}")


if __name__ == "__main__":
    asyncio.run(main())
```

Set `IMPRI_API_KEY` to a key with the `actions` scope. When the writer replies, a card titled "Run agent code: …" appears in the inbox with the code as its preview. Approve it from the inbox card: Slack, Telegram and Discord approval messages show only the title and the kind, not the code.

## What we ran

On 2026-12-03 with autogen-agentchat 0.7.5 against a local Impri server, the writer scripted with AutoGen's `ReplayChatCompletionClient`, the `work_dir` holding two archives older than seven days and one new one:

| Scenario | What happened | Archives deleted | Card |
|---|---|---|---|
| Approved | `find` and `du` ran, the writer got their output | 2 | `executed` |
| Rejected | the writer read `Code execution was not approved. Reason: Impri card act_… was rejected. Do not run this code again unchanged.` and ended | 0 | `rejected` |
| Expired (forced on the test server) | the same message with `expired` | 0 | `expired` |
| Two `sh` blocks in one reply | one card with both blocks, both ran after one approval | 2 | `executed` |
| Impri unreachable | `team.run()` raised `RuntimeError` (`ConnectError`), no code ran | 0 | none |
| Process killed while waiting, then started again | the new process got the same pending card back, no second card; one approval, one run | 2 | `executed` |
| `CancellationToken.cancel()` or `ExternalTermination.set()` while waiting | the run was still waiting 20 seconds later | 0 | `pending` |

The restart works because Impri returns a pending card with the same kind, title and preview instead of creating a new one. It only matches pending cards: once a card is decided, the same code proposed again gets a new card and needs a new approval.

## How long a run can wait

Neither cancelling the run nor an external termination interrupts a wait in progress: termination conditions are checked between agent turns, and `approval_func` doesn't receive the cancellation token. The card's `expires_in` (1,800 seconds here) is the longest the team waits. To stop a waiting run sooner, reject its card: the runner returns at its next poll, five seconds later at most.

## What Impri does and doesn't do

Impri shows the code to a person and records who approved or rejected it and when. It doesn't read the code, judge whether it is safe, or run it: `LocalCommandLineCodeExecutor` runs it on your machine, and AutoGen itself warns that it recommends `DockerCommandLineCodeExecutor` instead (we tested the local one). The gate only holds if this runner is the only agent in the team that can execute code.

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key with the `actions` scope and run the team on a scratch directory: the card appears in your inbox. To keep everything on your own machine, follow [Self-hosting](self-hosting.md) and set `IMPRI_URL=http://localhost:8484`. The same pattern for other frameworks: [Microsoft Agent Framework](human-in-the-loop-microsoft-agent-framework.md), [Semantic Kernel](human-in-the-loop-semantic-kernel.md), [CrewAI](human-approval-for-crewai-agents.md), [Pydantic AI](human-in-the-loop-pydantic-ai.md), [Claude Agent SDK](human-approval-claude-agent-sdk.md).
