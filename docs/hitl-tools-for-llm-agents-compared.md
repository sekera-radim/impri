# Human-in-the-Loop Tools for AI Agents, Compared

Which tools offer human approval for AI agent actions: OpenAI Agents SDK, LangGraph, Microsoft Agent Framework, n8n, Temporal and more, compared from docs.

Most agent frameworks can now pause a tool call until a person approves it: the OpenAI Agents SDK, Microsoft Agent Framework, LangGraph, LangChain, Mastra, Agno, Cloudflare Agents and CopilotKit. n8n, UiPath Maestro and Temporal do it as a workflow step. They differ in where the reviewer answers, whether a waiting approval survives a restart, whether the reviewer can edit the arguments, and when it expires.

---

## Which tools offer human-in-the-loop approval

Each row is from the vendor's own human-in-the-loop page, read on 2026-12-14 ([OpenAI Python](https://openai.github.io/openai-agents-python/human_in_the_loop/) and [JS](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/), [Microsoft](https://learn.microsoft.com/en-us/agent-framework/agents/tools/tool-approval), [LangGraph](https://docs.langchain.com/oss/python/langgraph/interrupts), [LangChain](https://docs.langchain.com/oss/python/langchain/human-in-the-loop), [Cloudflare](https://developers.cloudflare.com/agents/concepts/agentic-patterns/human-in-the-loop/), [Mastra](https://mastra.ai/docs/agents/human-in-the-loop) (read 2026-12-19), [CopilotKit](https://docs.copilotkit.ai/human-in-the-loop) (read 2026-12-20), [Agno](https://docs.agno.com/hitl/overview) (read 2026-12-21), [n8n](https://docs.n8n.io/build/integrate-ai/ai-examples/human-in-the-loop-for-tools), [UiPath](https://docs.uipath.com/maestro/automation-cloud/latest/user-guide/add-human-approval), [Temporal](https://docs.temporal.io/design-patterns/approval)). A dash means that page doesn't describe it, not that the product can't do it.

| Tool | How you mark the action | Where the reviewer answers | Waiting approval survives a restart | Reviewer can edit the arguments | Expiry |
|---|---|---|---|---|---|
| OpenAI Agents SDK (Python, TypeScript) | `needs_approval` / `needsApproval` on a tool | Your app: the run returns `interruptions` to show | Yes, if you store the serialized `RunState` | Approve or reject only | — |
| Microsoft Agent Framework (.NET, Python) | `approval_mode="always_require"`, `ApprovalRequiredAIFunction` | Your app: the run ends with an approval request | Yes, if you store the serialized `AgentSession` (`to_dict()` / `from_dict()` in Python); Microsoft describes that on its [session page](https://learn.microsoft.com/en-us/agent-framework/concepts/agents/conversations/session) (read 2026-12-22) | Approve or reject only | — |
| LangGraph | `interrupt(value)` inside a node | Your app resumes the graph (LangSmith Studio shows a form while you develop) | Yes, with a checkpointer and a `thread_id` | Yes: resume with the edited value | None: waits indefinitely |
| LangChain `HumanInTheLoopMiddleware` | `interrupt_on` per tool name | Your app resumes with a decision | Yes, with a checkpointer | Yes: an `edit` decision | — |
| Cloudflare Agents | `requiresApproval: true`, or `waitForApproval()` in a workflow | Your UI, from the pending approvals in the agent's state | Yes, across Durable Object hibernation | — | Workflow wait: 24 h default, up to 365 days |
| Mastra | `requireApproval: true` on a tool, or `requireToolApproval` on a call | Your app: the stream emits `tool-call-approval`, or `generate()` returns `suspended` | Yes, with a persistent storage provider; `listSuspendedRuns()` finds the run again | Approve or decline only; a decline can carry a reason for the model | — |
| Agno | `@tool(requires_confirmation=True)`, or `requires_confirmation_tools` on a toolkit; `@approval` also stores a record an admin resolves | Your app: `run()` returns `is_paused` and `active_requirements`; AgentOS can post Approve and Deny buttons in Slack | Yes, with a database: continue by `run_id` with the same database and session | Approve or reject, and a rejection can carry a note for the model; `requires_user_input` has the person fill named arguments instead | — |
| CopilotKit | `useHumanInTheLoop` registers a tool in React; `useInterrupt` renders an interrupt your agent emits (not on the Built-in Agent) | Your component in the chat calls `respond()` or `resolve()` | `useHumanInTheLoop`: open source keeps no durable data, the thread replays only with CopilotKit Intelligence or a persisting `AgentRunner`. `useInterrupt`: your agent framework's checkpointer | Your `respond()` value becomes the tool result; the model decides what runs next | — |
| n8n | A Human review step on the AI Agent's tools | n8n chat, Slack, Discord, Telegram, Teams, WhatsApp, Google Chat, email | — | No: the tool runs with the parameters shown | — |
| UiPath Maestro | A Human node in a Flow | Action Center or Slack, as your admin sets it up | — | — | — |
| Temporal | A Signal handler plus a wait condition | A separate approval interface you build | Yes: Signals are in the workflow's event history | — | You set it; Temporal lists "no timeout" as a pitfall |
| Impri | `POST /v1/actions`, or the MCP tool `impri_push_action`, from any framework | Web inbox; Slack, Discord and Telegram messages with Approve/Reject; ntfy, email and web push | Yes: the card is stored by Impri and any process reads it by id | Yes: the fields listed in `editable` (the preview text comes back with a diff) | `expires_in`: 72 h default, 5 minutes to 30 days |

---

## What the table tells you

**The pause is solved; the reviewer's side mostly isn't.** In every framework row the answer comes back through your own app. OpenAI's guide is explicit that a browser or mobile approval flow should "keep the complete snapshot in application-controlled server storage". That storage, the notification, the page the approver opens on their phone and the record of who decided are the work left to you. n8n and UiPath ship that side, but only for steps that run inside their platforms.

**Edits are rare.** Only LangGraph and LangChain's middleware let the reviewer change what the tool will run. n8n states the opposite: the tool runs with exactly the parameters shown. If your reviewers fix a draft rather than reject it, check this column first.

**Expiry is mostly yours to add.** LangGraph waits indefinitely, Temporal calls a missing timeout a common pitfall, and only Cloudflare documents a default. A refund approved three days late is a different decision from the one that was asked for, so give every request an end.

**Restarts need storage you choose.** A pause held in process memory is lost on deploy. LangGraph needs a durable checkpointer, Mastra a persistent storage provider, the OpenAI SDK needs you to save `RunState`, Temporal and Cloudflare persist it for you.

---

## A framework pause with an approval inbox behind it

These aren't exclusive. A common setup keeps the framework's pause and lets a dedicated approval gate own the reviewer's side: the agent pushes the proposed action, a person approves, edits or rejects it from the inbox or a chat message, and the agent executes only after it reads the approval. [LangChain's HumanInTheLoopMiddleware with an approval inbox](human-in-the-loop-for-langchain-agents.md) shows this end to end in Python, edits included.

```bash
# Push a proposed action from any agent, any framework
curl -X POST https://api.impri.dev/v1/actions \
  -H "Authorization: Bearer $IMPRI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "kind": "social.post",
    "title": "LinkedIn post: Q3 product update",
    "preview": { "format": "markdown", "body": "Excited to share..." },
    "editable": ["preview.body"],
    "expires_in": 14400
  }'
# → { "id": "...", "status": "pending", "inbox_url": "...", "expires_at": "..." }
```

Impri never runs the action itself; your code does, after the decision. The pieces that matter for durability are in [human-in-the-loop checkpoints in LangGraph](human-in-the-loop-langgraph.md) and [human-in-the-loop with the OpenAI Agents SDK](human-in-the-loop-openai-agents-sdk.md); in TypeScript, [the Vercel AI SDK's `toolApproval` with an approval inbox](human-approval-vercel-ai-sdk.md) shows how to resume from stored messages in another process, and [Mastra's `requireApproval` with an approval inbox](human-approval-mastra-agents.md) approves a paused tool call from a signed webhook, and [CopilotKit human-in-the-loop with the approval outside the chat](human-in-the-loop-copilotkit-ag-ui.md) moves a refund from the chat to a server tool and a signed webhook. In Python, [Agno human-in-the-loop with an approval inbox](human-approval-agno-agents.md) continues a paused run from a signed webhook in another process, and [Microsoft Agent Framework human-in-the-loop](human-in-the-loop-microsoft-agent-framework.md) stores the session and resumes it the same way. If you would rather self-host everything, [open-source human-in-the-loop tools](open-source-human-in-the-loop-tools.md) compares the options you can run yourself.

---

## Pull requests, documents and identity approvals

Three cases where a different tool already does part of the job:

- **Agents that open pull requests.** Your Git host's required reviews are the code review. [Human-in-the-loop review for AI agent pull requests](approve-ai-agent-pull-requests-before-merge.md) compares what GitHub, Copilot and GitLab enforce and shows a merge gate that merges only the commit the reviewer approved.
- **Agents that extract fields from documents.** Amazon A2I is closed to new customers and Google's Document AI review is deprecated; [human-in-the-loop document validation tools compared](human-in-the-loop-document-validation-tools-compared.md) lists what is left.
- **The approver is the account holder.** Auth0's asynchronous authorization asks that one user on their phone and hands the agent a token. It can't send the decision to anyone else; see [human-in-the-loop approvals with Auth0](human-in-the-loop-approvals-with-auth0.md).

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key and run the `curl` above: the card appears in your inbox, where you can edit the text and approve it. To keep everything on your own machine, follow [Self-hosting](self-hosting.md). The [minimal REST and MCP integration](how-to-add-human-approval-to-an-ai-agent.md) shows the agent side end to end.
