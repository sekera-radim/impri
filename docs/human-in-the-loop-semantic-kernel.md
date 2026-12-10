# Human-in-the-Loop for Semantic Kernel Function Calls

An auto function invocation filter turns a Semantic Kernel function call into an Impri card; your code sends only what a person approved, and only once.

---

## What Semantic Kernel gives you, and where it stops

Semantic Kernel has two filters that run before a function: `IFunctionInvocationFilter` for every invocation and `IAutoFunctionInvocationFilter` for the calls the model asks for. If a filter doesn't call `next`, the function doesn't run. Microsoft's own consent example ("Allow agents to automate tasks" on Microsoft Learn) uses that to ask `(Y/N)` with `Console.ReadLine()`. That works at a console. It doesn't work in a web app or a background worker, where nobody is reading the console and a request can't hold a thread open for hours.

Two dated facts for anyone starting now (read 2026-12-10):

| What | Status |
|---|---|
| Semantic Kernel .NET | 1.83.0, published 2026-12-04 on NuGet |
| Its successor | Microsoft Agent Framework, 1.0 GA on 2026-04-03 |
| Semantic Kernel support | at least a year after Agent Framework GA, with critical bug and security fixes; most new features go to Agent Framework (Microsoft, 2025-10-07) |
| Process Framework human-in-the-loop | documented, marked experimental |

New project? Agent Framework has tool approval built in: see [Human-in-the-Loop in Microsoft Agent Framework](human-in-the-loop-microsoft-agent-framework.md). Existing Semantic Kernel app? The pattern below needs no migration.

## The gate: the model proposes, a card waits

The model's call to `SendEmail` never runs. The filter stores the draft on an Impri card and tells the model it is waiting, and a separate sender sends what was approved. It's the [propose, approve, execute](the-propose-approve-execute-pattern.md) split, in Semantic Kernel types:

```csharp
using System.ComponentModel;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.SemanticKernel;

public interface IMailer { Task<string> SendAsync(string to, string subject, string body); }

public sealed class EmailPlugin(IMailer mailer)
{
    [KernelFunction, Description("Send an email to a customer.")]
    public Task<string> SendEmail(string to, string subject, string body) => mailer.SendAsync(to, subject, body);
}

public record EmailDraft(string To, string Subject, string Body);
public record Card(string Id, string Status, EmailDraft? Payload);
public record CardList(List<Card> Items);

public static class Impri
{
    public static readonly JsonSerializerOptions Json =
        new(JsonSerializerDefaults.Web) { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower };
}

// The model's path to SendEmail: the call becomes an Impri card, and the model is told so.
public sealed class ImpriApprovalGate(HttpClient impri, string conversationId) : IAutoFunctionInvocationFilter
{
    public async Task OnAutoFunctionInvocationAsync(
        AutoFunctionInvocationContext ctx, Func<AutoFunctionInvocationContext, Task> next)
    {
        if (ctx.Function.PluginName != "Email" || ctx.Function.Name != "SendEmail")
        {
            await next(ctx); // read-only functions run as usual
            return;
        }

        var draft = new EmailDraft(
            ctx.Arguments?["to"]?.ToString() ?? "",
            ctx.Arguments?["subject"]?.ToString() ?? "",
            ctx.Arguments?["body"]?.ToString() ?? "");
        var hash = Convert.ToHexString(SHA256.HashData(
            Encoding.UTF8.GetBytes($"{draft.To}\n{draft.Subject}\n{draft.Body}")))[..32];

        var res = await impri.PostAsJsonAsync("v1/actions", new
        {
            kind = "email.send",
            title = $"Email to {draft.To}".ReplaceLineEndings(" "),
            preview = new { format = "markdown", body = $"**To:** {draft.To}  \n**Subject:** {draft.Subject}\n\n{draft.Body}" },
            payload = draft,
            editable = new[] { "payload.body" },
            idempotency_key = $"sk-email:{conversationId}:{hash}",
            expires_in = 86400,
        }, Impri.Json);
        res.EnsureSuccessStatusCode();
        var card = (await res.Content.ReadFromJsonAsync<Card>(Impri.Json))!;

        // next(ctx) is never called, so SendEmail doesn't run here.
        ctx.Result = new FunctionResult(ctx.Function, card.Status switch
        {
            "pending" => $"Not sent. Waiting for a person to approve it (Impri action {card.Id}).",
            "approved" => $"Approved; the sender will send it (Impri action {card.Id}).",
            "executed" => $"Already sent (Impri action {card.Id}).",
            "execute_failed" => $"Approved, but sending failed (Impri action {card.Id}). Ask the user what to do.",
            _ => $"A person did not approve this email ({card.Status}). Do not send it again.",
        });
    }
}
```

The idempotency key is the conversation plus a hash of the draft. When the model or a retried request proposes the same email again, Impri returns the existing card instead of a second one, and the model reads its status: waiting, sent, or "did not approve, do not send it again".

The reviewer can edit `payload.body` in the inbox before approving. The edit replaces the stored value; the card's preview keeps the model's draft, and Impri stores no diff for payload edits, so keep the original yourself if you need the before and after (more in [editing drafts before approval](edit-ai-agent-drafts-before-approving.md)).

## The sender: your code, outside the chat

```csharp
// Your code's path: runs outside the chat, sends what was approved, once.
public sealed class ApprovedEmailSender(HttpClient impri, Kernel kernel, string ledgerPath)
{
    public async Task RunOnceAsync()
    {
        var list = await impri.GetFromJsonAsync<CardList>(
            "v1/actions?status=approved&kind=email.send&limit=100", Impri.Json);
        foreach (var card in list!.Items)
        {
            if (!Claim(card.Id)) continue; // another sender has it
            string status = "executed", detail = "";
            try
            {
                var e = card.Payload!; // payload.body holds the reviewer's edit, if any
                var sent = await kernel.InvokeAsync("Email", "SendEmail",
                    new() { ["to"] = e.To, ["subject"] = e.Subject, ["body"] = e.Body });
                detail = $"message id {sent.GetValue<string>()}";
            }
            catch (Exception ex) { status = "execute_failed"; detail = ex.Message; }
            (await impri.PostAsJsonAsync($"v1/actions/{card.Id}/result", new { status, detail }, Impri.Json))
                .EnsureSuccessStatusCode();
        }
    }

    bool Claim(string actionId)
    {
        using var db = new SqliteConnection($"Data Source={ledgerPath}");
        db.Open();
        var cmd = db.CreateCommand();
        cmd.CommandText = "INSERT OR IGNORE INTO sent_actions (action_id) VALUES ($id)";
        cmd.Parameters.AddWithValue("$id", actionId);
        return cmd.ExecuteNonQuery() == 1;
    }
}
```

`sent_actions` is a table with `action_id TEXT PRIMARY KEY`, in storage that outlives the process. The insert is the claim: two senders that pick up the same approved card both try it, one wins, and the email goes out once. The claim comes before the send on purpose: if the process dies in between, or the `/result` call fails after a send, the card stays `approved` in Impri and the ledger blocks a second send. `RunOnceAsync` throws in the second case; log it and look at that card, since a resend is the worse mistake for email. A rejected card, or one nobody decided within 24 hours (`expires_in`), is never listed, so it can't be sent. `kernel.InvokeAsync` doesn't pass through the auto invocation filter: the sender calls the plugin directly, and the model only ever reaches it through the gate.

Wiring it up:

```csharp
var impri = new HttpClient { BaseAddress = new Uri("https://api.impri.dev/") };
impri.DefaultRequestHeaders.Authorization = new("Bearer", Environment.GetEnvironmentVariable("IMPRI_API_KEY"));

var kernel = Kernel.CreateBuilder().AddOpenAIChatCompletion(modelId, openAiKey).Build();
kernel.Plugins.AddFromObject(new EmailPlugin(mailer), "Email");
kernel.AutoFunctionInvocationFilters.Add(new ImpriApprovalGate(impri, conversationId));

var settings = new OpenAIPromptExecutionSettings { FunctionChoiceBehavior = FunctionChoiceBehavior.Auto() };
var reply = await kernel.GetRequiredService<IChatCompletionService>()
    .GetChatMessageContentAsync(history, settings, kernel);

// Elsewhere, every 30 seconds or from your Impri webhook handler:
await new ApprovedEmailSender(impri, kernel, "sent.db").RunOnceAsync();
```

To run the sender as soon as someone decides, add a `callback_url` to the card and call `RunOnceAsync` from your [webhook](webhooks.md) handler.

## Why the gate doesn't set `Terminate`

`AutoFunctionInvocationContext.Terminate = true` stops the loop without another model call, which looks like the natural "pause". We measured it on 1.83.0 with a model response asking for two functions, `SendEmail` first and a read-only `GetUnpaidInvoices` second: the second never ran, and the `ChatHistory` held the assistant message with two tool call IDs but one tool result. The next request sent exactly that to the model: a tool call with no result, the incomplete chain that model APIs refuse ([LangChain lists it as INVALID_TOOL_RESULTS](https://docs.langchain.com/oss/python/langchain/errors/INVALID_TOOL_RESULTS)). Without `Terminate`, every call gets its result, and the model gets one more turn to tell the user the email is waiting for approval.

## What we ran

On 2026-12-10 with .NET 9, Microsoft.SemanticKernel 1.83.0 and its OpenAI connector pointed at a scripted OpenAI-compatible stub, against a local Impri server:

| Scenario | Result |
|---|---|
| Model calls the read-only function | it ran, no card |
| Model calls `SendEmail` | card `pending`, nothing sent, the model got "Not sent. Waiting for a person to approve it" |
| Same draft again, same conversation | same card, no second one |
| `SendEmail` and a read-only call in one response | both answered in `ChatHistory`, the read-only one ran |
| Approved with an edited body | the edited body sent once, card `executed`, message id in the audit log |
| Sender run again | nothing sent |
| Rejected, then proposed again | nothing sent; the model read "did not approve" |
| Two senders on one approved card | one email, card `executed` |
| The mailer throws | nothing sent, card `execute_failed` with the error |
| Same draft proposed after that failure | same card; the model read "Approved, but sending failed" |
| Impri unreachable when the model calls `SendEmail` | Semantic Kernel turned the exception into the result ("Error: Exception while invoking function. Connection refused …"), nothing sent |

## "doesn't implement any [KernelFunction]-attributed methods"

That `ArgumentException` comes from `ImportPluginFromType` or `AddFromObject` when the class has no method marked `[KernelFunction]`. We got it with both calls: "The NoAttributePlugin instance doesn't implement any [KernelFunction]-attributed methods." Put the attribute on each method the model may call, as on `SendEmail` above.

## What Impri does and doesn't do

Impri stores the card, notifies the reviewer and records who approved or rejected it, and when. It doesn't read the email, judge it, or send it: your sender does. The gate holds only if this plugin is the agent's only way to send mail.

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1), create an API key with the `actions` scope, set `IMPRI_API_KEY` and ask your agent to email someone: the card appears in your inbox. To keep everything on your machine, follow [Self-hosting](self-hosting.md) and use `http://localhost:8484/` as the base address.
