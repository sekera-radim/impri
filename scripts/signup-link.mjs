// scripts/signup-link.mjs — single place that builds the link every public
// site CTA (generated or hardcoded in markdown) uses to reach the cloud
// sign-up. `path` is the site-relative path of the page the link lives on;
// the app reads it back as `src` when the visitor signs up, so we know
// which page of impri.dev brought the account (owner decision 2026-12-16).
// It only ever travels as a URL query parameter — no cookie, no
// localStorage/sessionStorage, nothing stored in the visitor's browser.

const APP_SIGNUP_URL = 'https://app.impri.dev/?signup=1';

/**
 * Build the cloud sign-up link for a page at the given site-relative path.
 * Returned as an HTML-attribute-safe string (`&amp;`, not a bare `&`) —
 * every caller here embeds it straight into an `href="…"` template literal.
 */
export function signupHref(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw new Error(`signupHref: path must be a site-relative path starting with "/", got ${JSON.stringify(path)}`);
  }
  return `${APP_SIGNUP_URL}&amp;src=${encodeURIComponent(path)}`;
}

// A handful of docs/*.md and docs/use-cases/*.md files hardcode this exact
// link in their body text instead of going through a template. Rewriting
// the rendered HTML here — rather than editing each markdown source — keeps
// the `src` attribution in one place. Safe as a plain string replace: this
// literal URL (with its query string) is never used for anything other
// than a "go sign up" CTA.
export function withSignupSrc(html, path) {
  return html.split(APP_SIGNUP_URL).join(signupHref(path));
}
