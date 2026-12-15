# Terms of Service

_Last updated: 2026-12-15_

Plain-language terms for the hosted Impri cloud (`app.impri.dev` / `api.impri.dev`). The self-hosted server is separate — it is licensed under the [MIT License](https://gitlab.com/sekera.radim/impri/-/blob/main/LICENSE) and these terms do not apply to it. Impri is an early-stage product; this is a starting-point agreement, not exhaustive legal boilerplate.

The 2026-12-15 update names the operator (§1), drops the "beta" label from §3 without changing what it says about warranties and availability, and adds lifetime plans bought through AppSumo (§7a, and a paragraph in §8). Nothing else changed.

## 1. Acceptance

The hosted service is operated by **Radim Sekera**, a Czech sole trader (OSVČ) (IČO: 04217764, registered address: Kostelní 2022/18, 741 01 Nový Jičín, Czech Republic) — "Impri", "we", "us" in these terms.

By creating a project or using the hosted service, you agree to these terms. If you don't agree, don't use the hosted service (self-hosting is always an option).

## 2. The service

Impri is a human-in-the-loop approval gate for AI agents: an agent proposes an action, a human approves or rejects it, and the agent executes only after approval. The hosted service provides this as a managed instance.

## 3. Provided "as is"

The hosted service is provided **as is**, without warranties of any kind. We do our best to keep it available and correct, but we do not guarantee uptime, and there is no SLA. For anything critical, self-host — you keep full control and your data stays on your infrastructure.

## 4. Your account and API keys

- A project is identified by an **API key** — there is no email or password. **The key is your only credential; keep it secret.**
- You are responsible for all activity under your keys and for the content your agents push.
- We recommend creating a **second key as a backup** and storing keys in a password manager. Losing all of your keys for an anonymous project may mean the project cannot be recovered (see [Privacy](privacy.md) and [GDPR](gdpr.md)).

## 5. Acceptable use

Don't use the service to store or transmit illegal content, to abuse or overload the infrastructure, or to attempt to break project isolation or security. We may suspend or terminate accounts that do.

## 6. Approvals are your decision

Impri holds a proposed action until a human approves it, then hands the decision back to your agent. **Once you approve an action, the action and its consequences are yours.** Impri is a tool that surfaces and gates decisions; it does not make them for you and is not responsible for what an approved action does.

## 7. Billing

Paid tiers are processed by **Stripe**. You can cancel at any time; access continues until the end of the current billing period. Card data is handled by Stripe and never stored by us.

## 7a. Lifetime plans bought through AppSumo

A lifetime plan is a one-time purchase made on AppSumo instead of a subscription. You buy it from AppSumo and pay AppSumo, and AppSumo handles refunds under its own terms. These terms govern your use of Impri once the plan is active on a project. The lifetime tiers and their limits are in the [billing docs](billing.md#lifetime-plans-appsumo).

- **What "lifetime" means.** The plan stays active for as long as we operate the hosted Impri service. It is not tied to a number of years, and it does not outlast the service itself. If we ever decide to discontinue the hosted service, we will announce it at least **90 days** before it ends — in the dashboard, on impri.dev, and by email to your project's verified email notification channels — and the service keeps running until that date, so you can export your data or move to a self-hosted instance (the open-source core stays available under the MIT License).
- **What the plan includes.** The limits of the tier you bought, as listed on the AppSumo deal page on the day of purchase, and all future updates to the features available on that tier. We do not lower the limits of a tier you hold. Features introduced later only for subscription plans are not included unless we say so.
- **One project, one license.** A license is activated from your AppSumo account onto one Impri project. A project holds one lifetime plan at a time, a license cannot be split across projects, and a lifetime plan cannot be combined with a subscription on the same project. If you lose access to the project (for example, all of its keys and its recovery code), you can move the license to a new project by activating it again from your AppSumo account; the previous project then returns to the Free tier.
- **Changing tier.** Upgrades and downgrades between lifetime tiers are made in your AppSumo account under AppSumo's rules. The new limits apply once AppSumo confirms the change to Impri.
- **Refunds.** A lifetime plan is refunded through AppSumo, within the refund period AppSumo states for the deal (60 days at the time of writing). Impri does not refund a lifetime plan directly. After a refund the project returns to the Free tier; nothing in it is deleted.
- **Termination.** If we terminate a project for a violation of these terms (§5, §9), the lifetime plan on it ends too. Any refund is a matter between you and AppSumo.

## 8. Limitation of liability

To the maximum extent permitted by law, Impri and its operator are not liable for any indirect, incidental, or consequential damages, or for loss of data, revenue, or profits. Total liability for any claim is limited to the fees you paid for the service in the three months before the claim.

**Lifetime plans.** A lifetime plan (§7a) is paid to AppSumo once, not to Impri each period, so on its own it would never count toward the limit above. For this limit, what you paid AppSumo for your lifetime plan — the total across any tier changes, less anything refunded to you — is treated as an amount paid to Impri in the three months before the claim, whenever you bought it.

## 9. Termination

You can stop using the service at any time and erase your data (`DELETE /v1/project/data`). We may suspend or terminate access for violations of these terms or to protect the service.

## 10. Changes

We may update these terms; material changes will be reflected here with a new date. Continued use after a change means you accept it.

## 11. Governing law

These terms are governed by the laws of the Czech Republic, where the operator is based.

## 12. Contact

Questions about these terms: [support@impri.dev](mailto:support@impri.dev) or [sekera.dev](https://sekera.dev).
