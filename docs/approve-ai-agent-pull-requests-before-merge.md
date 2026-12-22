# Human-in-the-Loop Review for AI Agent Pull Requests

Which tools put a human between an AI agent's pull request and main: GitHub rules, Copilot's limits, GitLab approvals, and a merge gate tied to one commit.

The review step for pull requests an agent opens is already in your Git host. GitHub branch protection and rulesets, and GitLab approval rules on Premium and Ultimate, block the merge until people with write access approve; Copilot's cloud agent cannot approve or merge its own work. What they leave open: a token that can push can also merge, and nobody decides when an agent's PR ships.

---

## What GitHub, Copilot and GitLab enforce

Read on 2026-12-08 in GitHub's docs ([rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets), [protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches), [Copilot cloud agent](https://docs.github.com/en/copilot/concepts/agents/cloud-agent/risks-and-mitigations), [Copilot code review](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/request-a-code-review/use-code-review), [auto-merge](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/automatically-merging-a-pull-request), [plans](https://docs.github.com/en/get-started/learning-about-github/githubs-products)) and GitLab's ([approval rules](https://docs.gitlab.com/user/project/merge_requests/approvals/rules/), [approval settings](https://docs.gitlab.com/user/project/merge_requests/approvals/settings/)):

| Tool | The human step | Where it stops |
|---|---|---|
| GitHub branch protection and rulesets | A set number of approvals from people with write access. Options: dismiss approvals when the diff changes, require the latest push to be approved by someone other than its pusher, require code owners. | Admins (unless you apply the rules to them) and the roles, teams or GitHub Apps on a ruleset's bypass list can skip them. Private repositories need Pro, Team or Enterprise; rulesets are documented for Team and Enterprise. |
| Copilot cloud agent | Pushes only to its own `copilot/` branch, cannot approve or merge, and the person who asked can't approve its PR. A PR not attributed to a person needs one extra approval when the branch requires any (in rulesets a public preview, on by default). Actions workflows wait for **Approve and run workflows** unless you let them run automatically. | Covers Copilot's PRs, not your own agent's. |
| Copilot code review | Leaves a "Comment" review by default, which doesn't count toward required approvals. | An admin can turn on Copilot approvals; then its approval meets the required count like a teammate's. |
| GitHub auto-merge | Merges once the required reviews and checks pass; switched off if someone without write access pushes. | Decides nothing itself: it waits on your rules. |
| GitLab approval rules | Required approvals; settings to stop the author or committers from approving and to remove approvals when commits are added. | Premium and Ultimate only. |

---

## What a review in GitHub doesn't decide

- **A token that can push can merge.** GitHub's [fine-grained permissions](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) put the merge endpoint under Contents: write, the permission the agent needs to push its branch. Opening the PR is Pull requests: write. On a private repository of a Free account there are no protected branches, so nothing stops the agent merging its own PR.
- **The ship decision.** An approval says the diff is right. Whether the agent's PR goes out now, during a freeze, or after the person who owns the release has looked is a separate call, often by someone who isn't a reviewer of that repository.
- **The steps before the PR.** An agent that plans thirty dependency PRs across repositories, or wants to turn on auto-merge, has no GitHub review for that decision.

---

## A merge gate tied to the approved commit

The gate runs in CI or on a server with its own GitHub token and the Impri key. The agent opens PRs and never holds either.

```javascript
// merge-gate.mjs: runs in CI or on a server, never inside the agent.
// node merge-gate.mjs request owner/repo 42   -> opens one Impri card for the PR's current head
// node merge-gate.mjs execute <card id>        -> merges only that head, once approved
const GH = process.env.GITHUB_API_URL ?? "https://api.github.com";
const IMPRI = process.env.IMPRI_URL ?? "https://api.impri.dev";

const gh = (path, init = {}) =>
  fetch(GH + path, { ...init, headers: {
    Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json" } });
const impri = (path, init = {}) =>
  fetch(IMPRI + path, { ...init, headers: {
    Authorization: `Bearer ${process.env.IMPRI_API_KEY}`, "Content-Type": "application/json" } });
const getPr = async (repo, number) => (await gh(`/repos/${repo}/pulls/${number}`)).json();

async function request(repo, number) {
  const pr = await getPr(repo, number);
  if (pr.state !== "open") throw new Error(`PR is ${pr.state}`);
  const sha = pr.head.sha;
  const res = await impri("/v1/actions", { method: "POST", body: JSON.stringify({
    kind: "github.pr_merge",
    title: `Merge ${repo}#${number}: ${pr.title}`.slice(0, 500),
    preview: { format: "markdown", body:
      `**${pr.title}** by ${pr.user.login}\n\nHead \`${sha.slice(0, 12)}\` · ` +
      `${pr.changed_files} files · +${pr.additions} −${pr.deletions}\n\n${(pr.body ?? "").slice(0, 4000)}` },
    payload: { repo, number, head_sha: sha },
    target_url: pr.html_url,
    idempotency_key: `${repo}#${number}@${sha}`, // a new push gets a new card
    expires_in: 6 * 3600,
    undo: "Revert the merge commit and open a PR with the revert.",
  }) });
  if (!res.ok) throw new Error(`Impri ${res.status}`);
  return (await res.json()).id;
}

async function report(id, result) {
  const res = await impri(`/v1/actions/${id}/result`, { method: "POST", body: JSON.stringify(result) });
  if (!res.ok && res.status !== 409) throw new Error(`Impri ${res.status}`); // 409: another run reported first
}

async function execute(id) {
  const card = await (await impri(`/v1/actions/${id}`)).json();
  if (card.status !== "approved") return card.status; // pending, rejected, expired, executed…
  const { repo, number, head_sha } = card.payload;
  const res = await gh(`/repos/${repo}/pulls/${number}/merge`, { method: "PUT",
    body: JSON.stringify({ sha: head_sha, merge_method: "squash" }) });
  if (res.ok) {
    await report(id, { status: "executed", payload: { merge_sha: (await res.json()).sha } });
    return "merged";
  }
  const pr = await getPr(repo, number);
  if (pr.merged && pr.head.sha === head_sha) { // another run merged this head first
    await report(id, { status: "executed", payload: { merge_sha: pr.merge_commit_sha } });
    return "merged";
  }
  if (pr.state !== "open" || pr.head.sha !== head_sha) { // closed, or commits after the approval
    await report(id, { status: "execute_failed", detail: `GitHub ${res.status}: head is no longer the approved commit` });
    return "stale";
  }
  if (res.status === 405) return "waiting"; // GitHub's checks or reviews not met yet: retry later
  throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`); // token or request problem
}

const [cmd, a, b] = process.argv.slice(2);
console.log(cmd === "request" ? await request(a, Number(b)) : await execute(a));
```

What each part is for:

- **One card per commit.** The idempotency key carries the head SHA: asking twice for the same commit returns the same card, and a new push gets a new card.
- **The merge names the commit.** GitHub's [merge endpoint](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request) takes `sha`, "SHA that pull request head must match to allow merge", and answers 409 when it doesn't. An approval can't merge code pushed after it.
- **A failed merge is read back, not guessed.** Merged at the approved head means another run won: report `executed`. Head moved or PR closed: `execute_failed`. A 405 means GitHub's own rules aren't met yet (checks running, review missing): the card stays approved and the next run tries again. Any other status is a token or request problem, so the script fails loudly and the card waits for the fix.
- **Run `execute` on a schedule** every few minutes, or add a `callback_url` to the card and run it from your [webhook](webhooks.md) receiver.
- **Only the gate holds the Impri key.** Give it the `propose` scope: it opens and reads cards and reports results but cannot decide them, which an `actions` key can.

Tokens: give main a rule that requires a pull request, with the agent off any bypass list. If the gate merges as a GitHub App that is also bound by the rule, a merge needs both GitHub's review and the card. Putting only the gate's App on the bypass list makes the card the approval for those PRs: a choice to make on purpose.

---

## What we ran

On 2026-12-08, Node 22.22.2 ran the script above verbatim against a local Impri server and a stand-in for GitHub's two pull request endpoints that answers with the status codes GitHub documents (200, 403, 405, 409). Not against github.com itself.

- Same head requested twice: one card.
- Pending and rejected cards: no merge call.
- Approved: one merge with the approved SHA; the card became `executed` with the merge SHA as its result.
- A commit pushed after the approval: GitHub 409, nothing merged, card `execute_failed`; requesting again opened a new card for the new head.
- Approved while GitHub answered 405: the card stayed approved, and the retry merged it.
- A gate token GitHub refused (403): the script exited with the error, the card stayed approved, and with the token fixed the next run merged it.
- Two executors at once on one card: one merge, one `executed` record.
- A closed PR: no card.

Impri doesn't read the diff, run your checks or merge anything itself. It holds the decision; the gate is only real while the gate's token is the one way to merge.

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1) or [self-host it](self-hosting.md), create a `propose` key for the gate, not the agent, and run `request` on one open PR: the card shows the head commit and links to the diff. For agents that should ask before acting, not only before merging, see [human approval in your coding agent](how-to-get-human-approval-into-your-coding-agent.md) and [CI/CD agents](human-in-the-loop-ci-cd-ai-agents.md).
