# Make a Browser Agent Ask Before It Submits a Form

To make a browser agent ask for approval before it submits a form or buys something, stop the request in the browser, not the click, until a person says yes.

A check in front of `page.click()` misses an agent that presses Enter, and a rule in the prompt depends on the model following it. Below is a gate of about 120 lines for any agent that drives Chromium through Playwright or a debugging port, Playwright MCP included. The question goes to an inbox, so nobody has to watch the screen.

---

## What browser agents ask on their own

| Agent or tool | Its own confirmation (documentation read 2026-12-30) |
|---|---|
| [Claude in Chrome](https://support.claude.com/en/articles/12902428-use-claude-in-chrome-safely) | Confirms certain high-risk actions; "Manually approve" reviews every action |
| [Gemini computer use](https://ai.google.dev/gemini-api/docs/computer-use) | Returns `require_confirmation` for some steps; your application has to ask the user |
| [OpenAI computer use](https://developers.openai.com/api/docs/guides/tools-computer-use) | Tells you to confirm consequential actions such as purchases; the asking is your code |
| [Browser Use Cloud](https://docs.browser-use.com/cloud/agent/human-in-the-loop) | For approvals or payments, a person acts in the live view, then a follow-up run continues in the same session |
| [Playwright MCP](https://github.com/microsoft/playwright-mcp) | Says it "is **not** a security boundary"; its origin lists aren't one either |

If you sit next to the agent, the first row may be enough. The rest is for an agent that runs unwatched.

---

## The gate: stop the request, show it, let it through once

Every write the page makes passes through Playwright's `context.route()`. The gate puts the request itself on an approval card, not the agent's summary of it.

```javascript
// gate.mjs
import { randomUUID } from "node:crypto";

const IMPRI = process.env.IMPRI_URL ?? "https://api.impri.dev";
const SECRET = /pass|token|secret|csrf|card|cvc|cvv|iban/i;
const MARK = randomUUID();

async function impri(path, body) {
  const res = await fetch(`${IMPRI}/v1/actions${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${process.env.IMPRI_AGENT_KEY}`,
      "Content-Type": "application/json",
    },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Impri ${res.status}: ${await res.text()}`);
  return res.json();
}

// What the reviewer reads: the request itself, not the agent's summary of it.
async function describe(request) {
  const type = request.headers()["content-type"] ?? "";
  const body = request.postDataBuffer();
  if (!body) return "(no body)";
  if (type.startsWith("application/json")) {
    const hide = (key, value) => (SECRET.test(key) ? "(hidden)" : value);
    return JSON.stringify(JSON.parse(body), hide, 2);
  }
  if (!/^(application\/x-www-form-urlencoded|multipart\/form-data)/.test(type)) {
    return `(${body.length} bytes of ${type || "unknown type"})\n${body}`;
  }
  const form = await new Response(body, { headers: { "content-type": type } }).formData();
  return [...form]
    .map(([key, value]) => {
      if (SECRET.test(key)) return `${key} = (hidden)`;
      return `${key} = ${typeof value === "string" ? JSON.stringify(value) : `file ${value.name}`}`;
    })
    .join("\n");
}

async function ask(request, say) {
  const url = new URL(request.url());
  const { id } = await impri("", {
    kind: "browser.submit",
    title: `${request.method()} ${url.host}${url.pathname}`.slice(0, 200),
    preview: {
      format: "plain",
      body: `${request.method()} ${url.href}\n\n${await describe(request)}`,
    },
    expires_in: 3600,
    idempotency_key: randomUUID(), // one card per request, never shared
  });
  await say(`Waiting for a person to approve ${id}. Nothing was sent.`);
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    const card = await impri(`/${id}`).catch(() => null); // a lost poll: ask again
    if (card && card.status !== "pending") return { id, status: card.status };
  }
}

const NEXT = {
  approved: "Approved. Submit the same form again, unchanged.",
  rejected: "Rejected by a person. Do not submit this form again.",
};

export async function gate(context, { allow = [], alsoAsk = [] } = {}) {
  const asked = new Map();
  await context.routeWebSocket(/.*/, (ws) => ws.close());
  await context.route("**/*", async (route) => {
    const request = route.request();
    const hit = (list) => list.some((pattern) => pattern.test(request.url()));
    const reads = ["GET", "HEAD", "OPTIONS"].includes(request.method());
    if (reads ? !hit(alsoAsk) : hit(allow)) return route.continue();

    // A line on top of the page, so that the agent's next snapshot contains it
    const tell = async (text) => {
      try {
        await request.frame().evaluate((line) => {
          const box = document.querySelector("#gate") ?? document.createElement("p");
          box.id = "gate";
          box.textContent = line;
          document.body.prepend(box);
        }, text);
      } catch {
        console.log(text); // the tab is closed, or so new that it has no page yet
      }
    };

    // An upload gets a new boundary on every submit: compare it with a mark instead.
    // The mark is secret, so a page can't write it into a field to fake a match.
    const type = request.headers()["content-type"] ?? "";
    const boundary = /boundary=(\S+)/.exec(type)?.[1] ?? MARK;
    const same = `${request.method()} ${request.url()} ${type}\n${request.postData()}`
      .replaceAll(boundary, MARK);
    let entry = asked.get(same);
    if (!entry) {
      entry = { status: "pending", line: "Asking a person. Nothing was sent." };
      asked.set(same, entry);
      const say = (line) => tell((entry.line = line));
      ask(request, say).catch((error) => {
        console.error("not sent:", error.message);
        return { status: "error" };
      }).then(async (card) => {
        Object.assign(entry, card);
        if (!(card.status in NEXT)) asked.delete(same); // expired or error: may ask again
        await say(NEXT[card.status] ?? `Not sent (${card.status}). Submitting asks again.`);
      });
    }
    if (entry.status !== "approved") {
      // Refuse now, never hold: a held request goes out when its tab is closed.
      // 204 keeps the filled form on screen; for a script the request just fails.
      await (request.isNavigationRequest()
        ? route.fulfill({ status: 204 })
        : route.abort("blockedbyclient"));
      return tell(entry.line);
    }

    asked.delete(same); // one approval, one request
    await route.continue();
    const response = await request.response().catch(() => null);
    await impri(`/${entry.id}/result`, {
      status: response && response.status() < 400 ? "executed" : "execute_failed",
    }).catch((error) => console.error("result not reported:", error.message));
  });
}
```

Start the browser with the gate in it:

```javascript
// browser.mjs
import { chromium } from "playwright";
import { gate } from "./gate.mjs";

const context = await chromium.launchPersistentContext("./profile", {
  headless: true,
  serviceWorkers: "block",
  args: ["--remote-debugging-port=9222"],
});
await gate(context, {
  allow: [/^https:\/\/shop\.example\/(login|cart)$/], // POSTs that need nobody
  alsoAsk: [/\/checkout\/confirm/], // GETs that do something
});
console.log("gated browser on http://127.0.0.1:9222");
```

Run it with Node after `npm install playwright` and `npx playwright install chromium`. `IMPRI_AGENT_KEY` should be a key with the `propose` scope: it can ask, but it [can't approve](api-keys.md). Then point the agent at the same browser:

```bash
npx @playwright/mcp@latest --cdp-endpoint http://127.0.0.1:9222
```

---

## What the agent sees

The agent clicks **Place order**. The click returns at once, the filled form stays, and the page starts with a new line: `Waiting for a person to approve act_…. Nothing was sent.` After the decision the line changes to `Approved. Submit the same form again, unchanged.` or to `Rejected by a person. Do not submit this form again.` The agent reads it in its next snapshot and submits again.

Why twice? Our first version held the request open until the decision, which looks simpler and isn't safe. When the agent closed a tab with a held `fetch` in it, the browser **sent the order, even after a rejection**. Held page loads also made Playwright's clicks time out. So the gate refuses at once and lets the same content through once, after the approval.

---

## What got through when we tried to get around it

We ran both files on 2026-12-30 with Playwright 1.66.1 and Playwright MCP 0.0.88 against a local Impri server and a test shop that records what reaches it. A script pressed the buttons, not a model, so this doesn't show how well an agent follows the line on the page. Nobody approved anything in the first three rows.

| What the agent did | What reached the shop |
|---|---|
| Click, Enter in a field, `form.submit()`, `requestSubmit()`, a form in an iframe or a new tab, a file upload, `fetch`, `sendBeacon`, a service worker, a WebSocket message | Nothing. Without the gate, all of them |
| A form that uses GET | Nothing, because its address is in `alsoAsk`. Unlisted GETs pass |
| `page.request.post()`, or the same call through Playwright MCP's `browser_run_code_unsafe` | **The order.** These calls don't go through the page |
| Submitted again after approval, then three times in a row | One order |
| Changed a field after approval | Nothing; a new card for the new content |
| Submitted again after a rejection | Nothing, and no second card |
| Submitted while Impri was unreachable, or let the card expire | Nothing; submitting asks again |
| Closed the tab while the card was waiting | Nothing |
| Killed the gate process | Nothing: the browser stopped with it |

---

## Where this gate ends

- **Take away the side doors.** Don't give the agent `browser_run_code_unsafe`, a shell, or an API key for the same shop. Whoever can open port 9222 can send requests outside the page.
- **List what may pass.** Logins, search boxes and analytics often use POST too. Put the harmless ones in `allow`, or the inbox fills with cards nobody reads. A redirect after a request that passed isn't checked again. WebSockets are closed, so a site that needs them won't fully work.
- **Secrets stay off the card.** Fields named like passwords, tokens or card numbers show as `(hidden)`. Extend `SECRET` for your forms; a body in another format is shown as it is.
- **The card shows the address and the body, not the headers,** and for an upload only the file name. The request Playwright hands to the gate leaves the content out, so a swapped file of the same name isn't noticed.
- **Some pages change the request each time.** If a script adds a timestamp or a fresh token, the approved request never comes back and the gate asks again. Try your site first.
- **A restart forgets approvals.** They live in memory.

Impri stores the request and the decision; the gate does the blocking. For agents that click by coordinates on a whole desktop, see [computer-use agents](human-in-the-loop-for-computer-use-ai-agents.md); for a gate inside your own Playwright script, see [browser automation](human-approval-for-ai-agent-browser-automation.md).

---

## Next step

[Create a free Impri account](https://app.impri.dev/?signup=1), make a `propose` key, start `browser.mjs`, and let your agent submit a harmless contact form: its fields should be in your inbox before anything is sent. Prefer your own server? Set `IMPRI_URL` and follow [self-hosting](self-hosting.md).
