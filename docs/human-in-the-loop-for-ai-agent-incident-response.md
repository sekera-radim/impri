# Human-in-the-Loop Incident Response for AI Agents

Human-in-the-loop incident response: an AI agent proposes a Kubernetes rollback, a person approves it, and it runs only if nothing else has changed.

---

## What to gate during an incident

Let the agent read everything it needs: logs, metrics, recent deploys. Ask a person before it changes production. During an incident there is a second risk besides a wrong diagnosis: the approval arrives minutes later, and a colleague may have shipped a fix in between.

| Step | Wait for a person? |
|---|---|
| Read logs, compare revisions, draft a timeline | No |
| Restart one stateless pod | Usually not |
| Roll back a deploy, scale down, fail over | Yes |
| Revoke a leaked credential | Yes, with a short deadline |
| Change data in a database | Always |

---

## Why an approved `kubectl rollout undo` can make it worse

We ran the command a minute late on purpose (Kubernetes 1.33.1 in a local k3s, 2026-12-26). Revision 1 was good, revision 2 was broken, and the approval was for "roll back".

| What happened before the command ran | Command | Version running afterwards |
|---|---|---|
| A colleague deployed a hotfix as revision 3 | `rollout undo` | Revision 2, the broken one |
| The same command had already run once (a retry) | `rollout undo` | Revision 2, the broken one |
| A colleague deployed a hotfix as revision 3 | `rollout undo --to-revision=1` | Revision 1, the hotfix is gone |
| The same command had already run once (a retry) | `rollout undo --to-revision=1` | Correct, but the retry fails: "unable to find specified revision 1 in history" |

A plain undo means "whatever came before now", and a rollback gives the old version a new revision number. So the approval has to name the exact version to leave and the exact version to go to, and the executor has to check both at the moment it writes.

---

## The proposal: facts from the cluster, one card

The agent passes an incident id, the deployment, a revision and its reason. The script looks up the rest, so the approver sees real images and pod counts next to the agent's words.

```python
# cluster.py
import hashlib
import json
import os
import re
import subprocess

import httpx

http = httpx.Client(base_url=os.environ.get("IMPRI_URL", "https://api.impri.dev"), timeout=15,
                    headers={"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"})
NAME = re.compile(r"[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?")  # a name can never be a kubectl flag


def kubectl(*args: str, stdin: str | None = None) -> str:
    return subprocess.run(["kubectl", *args], input=stdin, check=True, capture_output=True,
                          text=True, timeout=30).stdout


def read(kind: str, namespace: str, name: str) -> dict:
    if not (NAME.fullmatch(namespace) and NAME.fullmatch(name)):
        raise ValueError("invalid name")
    return json.loads(kubectl("get", kind, name, "-n", namespace, "-o", "json"))


def template(obj: dict) -> dict:
    """The pod template of a Deployment or ReplicaSet, without the label Kubernetes adds."""
    pod = obj["spec"]["template"]
    pod["metadata"]["labels"].pop("pod-template-hash", None)
    return pod


def digest(pod: dict) -> str:
    return hashlib.sha256(json.dumps(pod, sort_keys=True).encode()).hexdigest()


def owned_by(replicaset: dict, deployment: dict) -> bool:
    owners = replicaset["metadata"].get("ownerReferences", [])
    return any(o["uid"] == deployment["metadata"]["uid"] for o in owners)


def title(p: dict) -> str:
    return f"Roll back {p['namespace']}/{p['deployment']} to {p['to']}"
```

```python
# propose.py
import json
import sys

from cluster import digest, http, kubectl, owned_by, read, template, title

REVISION = "deployment.kubernetes.io/revision"


def images(pod: dict) -> str:
    return ", ".join(c["image"] for c in pod["spec"]["containers"])


def propose(incident: str, namespace: str, name: str, revision: str, reason: str) -> dict:
    """Open one card for this rollback. The agent supplies the arguments, the cluster the facts."""
    deployment = read("deployment", namespace, name)
    history = json.loads(kubectl("get", "replicasets", "-n", namespace, "-o", "json"))["items"]
    target = next(r for r in history if owned_by(r, deployment)
                  and r["metadata"]["annotations"].get(REVISION) == revision)
    now, then = template(deployment), template(target)
    current = deployment["metadata"]["annotations"][REVISION]
    ready = deployment["status"].get("readyReplicas", 0)
    payload = {"namespace": namespace, "deployment": name,
               "from": digest(now), "to": target["metadata"]["name"]}
    res = http.post("/v1/actions", json={
        "kind": "incident.rollback",
        "title": title(payload),
        "preview": {"format": "plain", "body": "\n".join([
            f"Incident: {incident}",
            f"Running: revision {current}, {images(now)}, {ready}/{deployment['spec']['replicas']} ready",
            f"Roll back to: revision {revision}, {images(then)}, created {target['metadata']['creationTimestamp']}",
            f"Agent's reason: {reason}",
        ])},
        "payload": payload,
        "undo": f"kubectl -n {namespace} rollout undo deployment/{name} --to-revision={current}",
        "idempotent": True,
        "idempotency_key": f"{incident}/{namespace}/{name}/{payload['from'][:16]}/{payload['to']}",
        "expires_in": 900,
    })
    return res.raise_for_status().json()


if __name__ == "__main__":  # python propose.py INC-42 shop api 1 "5xx since the 14:02 deploy"
    card = propose(*sys.argv[1:6])
    print(card["id"], card["status"])
```

The approver gets this on their phone or in the inbox:

```text
Roll back shop/api to api-77d554865
Incident: INC-42
Running: revision 2, shop-api:1.37, 0/2 ready
Roll back to: revision 1, shop-api:1.36, created 2026-12-26T12:34:02Z
Agent's reason: 5xx since the 14:02 deploy
```

The payload holds a hash of the running pod template, not the template itself, because templates can contain secrets in environment variables. Proposing the same rollback again returns the same card, so an agent in a loop can't flood the person on call.

---

## The executor: check again, then write in one step

This runs as its own process with its own cluster credentials. The agent never holds them.

```python
# executor.py
import json
import subprocess
import time

import httpx

from cluster import digest, http, kubectl, owned_by, read, template, title


def roll_back(card: dict) -> tuple[str, str]:
    p = card["payload"]
    if card["title"] != title(p):
        return "execute_failed", "the card's title names another target"
    deployment = read("deployment", p["namespace"], p["deployment"])
    target = read("replicaset", p["namespace"], p["to"])
    if not owned_by(target, deployment):
        return "execute_failed", "the target belongs to another deployment"
    now, then = template(deployment), template(target)
    if now == then:  # an earlier pass did it, or a person was faster
        return "executed", f"{p['to']} is already the running version"
    if time.time() > card["expires_at"]:
        return "execute_failed", "approved, but too old to run"
    if digest(now) != p["from"]:
        return "execute_failed", "somebody deployed after this was proposed"
    # The API server checks `test` and writes in one step, so a deploy landing right now wins.
    kubectl("patch", "deployment", p["deployment"], "-n", p["namespace"], "--type=json",
            "--patch-file=/dev/stdin", stdin=json.dumps([
                {"op": "test", "path": "/spec/template", "value": now},
                {"op": "replace", "path": "/spec/template", "value": then},
            ]))
    return "executed", f"rolled back to {p['to']}"


def one_pass() -> None:
    query = {"status": "approved", "kind": "incident.rollback", "limit": 100}
    for card in http.get("/v1/actions", params=query).raise_for_status().json()["items"]:
        try:
            status, detail = roll_back(card)
        except subprocess.SubprocessError as err:
            status, detail = "execute_failed", str(err.stderr or err).strip()
            if time.time() < card["expires_at"]:
                print(card["id"], "will retry:", detail, flush=True)
                continue  # still approved, so the next pass looks again
        except (KeyError, TypeError, ValueError) as err:
            status, detail = "execute_failed", f"unusable card: {err!r}"
        res = http.post(f"/v1/actions/{card['id']}/result", json={"status": status, "detail": detail})
        print(card["id"], status, detail, res.status_code, flush=True)


if __name__ == "__main__":
    while True:
        try:
            one_pass()
        except httpx.HTTPError as err:  # Impri unreachable: nothing is lost, look again
            print("will retry:", err, flush=True)
        time.sleep(5)
```

The patch carries a `test` on the pod template it just read. If a deploy lands between the read and the write, the API server refuses the whole patch. Scaling doesn't touch the pod template, so an autoscaler can't block a rollback.

`executed` means the cluster accepted the rollback, not that the service is healthy. Let the agent watch `kubectl rollout status` and report back.

Give the executor a role that can do only this:

```yaml
# rbac.yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: rollback-executor
  namespace: shop
rules:
  - apiGroups: ["apps"]
    resources: ["replicasets"]
    verbs: ["get"]
  - apiGroups: ["apps"]
    resources: ["deployments"]
    resourceNames: ["api"]
    verbs: ["get", "patch"]
```

---

## What we measured

Same cluster, a local Impri server, each case on its own deployment:

| Case | Result |
|---|---|
| Approved, nothing changed | Rolled back, card `executed` |
| Hotfix deployed before the approval | Not touched, `execute_failed`: "somebody deployed after this was proposed" |
| Hotfix lands between the executor's read and its write | Patch refused, hotfix stays, next pass closes the card |
| Scaled from 2 to 3 replicas while waiting | Rolled back, still 3 replicas |
| Two executors at the same moment | One patch accepted, one refused; one rollback |
| Executor stops after the patch, before its report | Next pass sees the target running and reports `executed` |
| A person rolled back by hand first | No second change, `executed` |
| Approved, but picked up after the 15 minutes | Not run |
| Rejected | Not run |
| The payload names another deployment than the card's title | Not run |
| The agent's key tries to approve | `403` |

---

## Reaching the person on call

- **Set a short deadline.** `expires_in: 900` closes an unanswered card after 15 minutes; the minimum is 300 seconds. When the card reads `expired`, page someone through your on-call tool.
- **Send it where they already look.** Connect [Slack](slack-approval.md) or [Telegram](telegram-approval.md) and they can decide from the message.
- **Use it in the review.** The [audit log](audit-log.md) records when the rollback was proposed, decided and run.

## Where this doesn't fit

- **Argo CD or Flux manages the deployment.** With automatic sync it can put the old state back. Let the agent propose a revert in Git instead.
- **The deploy changed a database schema or a ConfigMap.** Going back to the old pod template reverts neither. Say so in the reason.
- **You need alerting or paging.** Impri does neither. It holds the card, notifies the approver and records the decision; your executor makes the change.

For restarts and scaling through a Kubernetes MCP server, see [human-in-the-loop for DevOps agents](human-in-the-loop-for-devops-ai-agents.md).

---

## Next step

[Start free on Impri Cloud](https://app.impri.dev/?signup=1) and create an API key with the `propose` scope; both scripts work with it, and it can't approve anything. Run `pip install httpx`, set `IMPRI_API_KEY`, start `python executor.py`, and on a test deployment with two revisions run `python propose.py INC-42 shop api 1 "5xx since the 14:02 deploy"`. To keep everything inside your network, run Impri from [Self-hosting](self-hosting.md) and set `IMPRI_URL` to it.
