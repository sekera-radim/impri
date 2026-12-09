# Human-in-the-Loop Document Validation Tools Compared

Human review of extracted document fields, compared as of December 2026: Amazon A2I, Google, Azure, UiPath, Rossum, Label Studio, and a review step you build.

For a new project in December 2026, the cloud review services are mostly gone. Amazon A2I stopped taking new customers on July 30, 2026, Google deprecated Document AI Human-in-the-Loop in January 2024, and Azure Document Intelligence returns confidence scores and leaves routing and review to you. What remains is an IDP suite's own validation screen, a labeling tool, or a review step you build yourself.

---

## Where human validation lives today

| Tool | Open to new customers? | What sends a document to a person | Where the reviewer works | How the result reaches your code |
|---|---|---|---|---|
| Amazon A2I with Textract | No. "A2I entered maintenance mode in July 2026 and no longer accepts new customers"; other accounts get `InvalidParameterException` ([Textract docs](https://docs.aws.amazon.com/textract/latest/dg/API_HumanLoopConfig.html)) | `HumanLoopConfig` conditions, e.g. a key's confidence below a value or a missing key | A2I worker task: your private workforce, Mechanical Turk or a Marketplace vendor | JSON output in your S3 bucket |
| Google Document AI HITL | No. Listed as deprecated on January 16, 2024 ([deprecations](https://docs.cloud.google.com/document-ai/docs/deprecation)); its docs URL now opens that list | n/a | n/a | n/a |
| Azure AI Document Intelligence | The service is, but it has no review step: you get a confidence per field and build the rest ([transparency note](https://learn.microsoft.com/en-us/legal/cognitive-services/document-intelligence/transparency-note)) | Your threshold. Microsoft's example: below 0.80 goes to a human | Yours to build | Yours to build |
| UiPath Document Understanding | Yes | Your workflow | [Validation Station](https://docs.uipath.com/document-understanding/docs/validation-station), attended or as an Action Center task | "Wait for Document Validation Action and Resume" |
| Rossum | Yes (its knowledge base now redirects to Coupa's portal) | Configured in Rossum | Rossum's validation screen; annotations move `to_review` → `reviewing` → `exported` (or `confirmed`, where the queue enables it) | Webhook `annotation_content.confirm` with the content ([API docs](https://rossum.app/api/docs/openapi/guides/extensions/)) |
| Label Studio (Apache 2.0) | Yes, self-hosted | You import model predictions | Labeling UI; "Predictions cannot be modified and are always read-only", the reviewer corrects a copy ([docs](https://labelstud.io/guide/predictions)) | JSON export or target storage |
| Impri (MIT core) | Yes, self-hosted or cloud | Your code | Approval inbox card: approve, reject, edit whitelisted fields, open the document | `GET /v1/actions/:id` or a webhook |

Vendor pages read on 2026-12-09.

---

## Which one fits

- **You are buying extraction too.** An IDP suite (UiPath, Rossum) shows the page next to the fields, with boxes around what it read. That is a document workbench, and nothing here replaces it.
- **You want training data.** Label Studio is a labeling tool: corrections become annotations you export and retrain on.
- **Extraction is your own code** (an LLM prompt, a Textract or Azure call) and what you fear is a wrong total landing in the accounting system. Then you need a gate in front of the write, and that is the part Impri does. It doesn't render the PDF, draw boxes or decide which documents need a look: your code decides, the card links to the file, and the person approves, corrects or rejects.

---

## A review step in front of the write

```python
import hashlib
import os
from datetime import date
from decimal import Decimal, InvalidOperation

import httpx

impri = httpx.Client(
    base_url=os.environ.get("IMPRI_BASE_URL", "https://api.impri.dev"),
    headers={"Authorization": f"Bearer {os.environ['IMPRI_API_KEY']}"},
)
FIELDS = ["invoice_number", "vendor", "invoice_date", "total"]
MIN_CONFIDENCE = 0.90


def as_decimal(text):
    try:
        return Decimal(text)
    except (InvalidOperation, TypeError):
        return None


def review_reasons(ex):
    """Why a person should check this extraction. Empty list = straight through."""
    reasons = [f"{f} confidence {ex[f]['confidence']:.2f}"
               for f in FIELDS if ex[f]["confidence"] < MIN_CONFIDENCE]
    total = as_decimal(ex["total"]["value"])
    lines = [as_decimal(v) for v in ex["line_totals"]]
    if None in lines:
        reasons.append("a line item does not parse")
    elif total != sum(lines):
        reasons.append(f"line items add up to {sum(lines)}, total reads {ex['total']['value']}")
    return reasons


def request_review(doc_id, pdf_bytes, doc_url, ex, reasons, attempt=1):
    digest = hashlib.sha256(pdf_bytes).hexdigest()[:16]
    rows = "\n".join(f"| {f} | {ex[f]['value']} | {ex[f]['confidence']:.2f} |" for f in FIELDS)
    values = {f: ex[f]["value"] for f in FIELDS}  # strings: the inbox edits text
    card = impri.post("/v1/actions", json={
        "kind": "document.validate",
        "title": f"Check invoice {values['invoice_number']} from {values['vendor']}",
        "preview": {"format": "markdown", "body": "**Why:** " + "; ".join(reasons)
                    + "\n\n| Field | Extracted | Confidence |\n|---|---|---|\n" + rows},
        "target_url": doc_url,  # the card links to the document itself
        "payload": {"document_id": doc_id, "model": values, "fields": values},
        "editable": [f"payload.fields.{f}" for f in FIELDS],  # model stays as extracted
        "idempotency_key": f"docval:{doc_id}:{digest}:{attempt}",
    })
    card.raise_for_status()
    return card.json()["id"]


def report(action_id, **result):
    done = impri.post(f"/v1/actions/{action_id}/result", json=result)
    if done.status_code == 409:  # another worker recorded a result first
        return False
    done.raise_for_status()
    return True


def post_reviewed(action_id, write_invoice):
    card = impri.get(f"/v1/actions/{action_id}").json()
    if card["status"] != "approved":
        return card["status"]  # pending: later; rejected or expired: nothing is written
    doc_id, fields = card["payload"]["document_id"], card["payload"]["fields"]
    model = card["payload"]["model"]
    total = as_decimal(fields["total"])
    try:
        date.fromisoformat(fields["invoice_date"])
    except ValueError:
        total = None
    if total is None:  # a reviewer can mistype too
        report(action_id, status="execute_failed", detail="reviewed total or date does not parse")
        return "review_again"
    corrections = {f: [model[f], fields[f]] for f in FIELDS if fields[f] != model[f]}
    write_invoice(doc_id, fields, total)  # must be a no-op for a document_id it already has
    if report(action_id, status="executed", payload={"corrections": corrections}):
        return "posted"
    return "already_posted"
```

1. **Route by rules, not only by confidence.** A total read with confidence 0.61, line items that add up to 1,250.00 under a total of 125.00, or a line item that does not parse opens a card. A clean invoice is written without one.
2. **The card holds two copies.** `payload.model` is what the extractor read; only `payload.fields.*` is editable. In our run an edit to `payload.model.total` came back `422` with the list of editable fields.
3. **One card per file version.** The idempotency key returns the existing card in any state: we sent an already executed document again and got the same card back, no new one.
4. **The executor checks the reviewed values.** A reviewer typed `12O0.00`; the executor marked the card `execute_failed`. Because the same key would hand back that failed card, the retry passes `attempt=2`, which opened a new card that was then approved as `1200.00`.

---

## What the card keeps of an edit

On approval, Impri writes the edited value over `payload.fields.total`. The decision's `final_preview` and `diff` cover the preview text only: after the correction `final_preview` still showed 125.00 and there was no diff, and the audit log records `action.approved` without values. That is why the model's reading travels in `payload.model` and the executor posts `{"corrections": {"total": ["125.00", "1250.00"]}}` as the result payload (stored with the card, up to 16 KB): it is the record you count extraction accuracy from.

Three more things we saw. Edits sent with a rejection are ignored. Bulk decisions take no edits, so a reviewer who corrects values opens each card. Two executors on one approved card wrote one row (the write is a no-op for a known `document_id`), and the second got `409` from `/result`.

---

## What we ran

On 2026-12-09: Python 3.12 with httpx 0.28.1, a local Impri server built from the repository, SQLite as the accounting system, and a reviewer key deciding through the API the inbox calls. Ten scenarios and five cards; every result above is what we observed.

---

## Next step

[Self-host Impri](self-hosting.md) (`docker compose up`; the first admin key is in the server log) or [start free on Impri Cloud](https://app.impri.dev/?signup=1), create an `actions` key for the pipeline, and send one low-confidence invoice through `request_review`: the card appears in your [inbox](inbox.md). When the document is an invoice that also needs a payment decision, see [approving AI agent invoices and expense reports](approve-ai-agent-expense-reports-and-invoices.md); for corrections to text rather than fields, [editing an agent's draft before approving](edit-ai-agent-drafts-before-approving.md).
