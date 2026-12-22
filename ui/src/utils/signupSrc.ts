// ui/src/utils/signupSrc.ts
//
// The public site's CTA links to app.impri.dev carry `?signup=1&src=<path>`,
// where `<path>` is the site-relative path of the page the link was on
// (owner decision 2026-12-16: know which page brought each sign-up). Read it
// once from the URL on sign-up — never written to a cookie or to
// localStorage/sessionStorage, so it needs no consent banner and carries no
// state across visits.

/** Reads `src` from a page's query string (e.g. `window.location.search`). */
export function readSignupSrc(search: string): string | null {
  return new URLSearchParams(search).get('src')
}

// The outside site a visitor came from, by name and only from this list. The full address is never
// read further than its host, and a host that is not listed becomes "via-other": it could be a
// company's intranet or webmail, which would say more about the person than about our marketing.
// The same list as www/source.js; a test keeps the two alike.
// First match wins, so a narrower host stands before the wider one (gemini.google.com, google).
const KNOWN_SITES: readonly (readonly [string, RegExp])[] = [
  ['gemini', /^gemini\.google\.com$/],
  ['google', /^(www\.)?google\.(com|[a-z]{2}|com?\.[a-z]{2})$|^com\.google\.android\.googlequicksearchbox$/],
  ['copilot', /^(copilot\.microsoft\.com|(copilot|m365)\.cloud\.microsoft)$/],
  ['bing', /(^|\.)bing\.com$/],
  ['duckduckgo', /(^|\.)duckduckgo\.com$/],
  ['seznam', /^search\.seznam\.cz$/],
  ['brave', /^search\.brave\.com$/],
  ['yahoo', /(^|\.)search\.yahoo\.com$/],
  ['ecosia', /(^|\.)ecosia\.org$/],
  ['chatgpt', /(^|\.)(chatgpt|chat\.openai)\.com$/],
  ['claude', /(^|\.)claude\.(ai|com)$/],
  ['perplexity', /(^|\.)perplexity\.ai$/],
  ['github', /(^|\.)github\.com$/],
  ['gitlab', /^gitlab\.com$/],
  ['npm', /(^|\.)npmjs\.com$/],
  ['appsumo', /(^|\.)appsumo\.com$/],
  ['youtube', /(^|\.)(youtube\.com|youtu\.be)$/],
  ['linkedin', /(^|\.)(linkedin\.com|lnkd\.in)$|^com\.linkedin\.android$/],
  ['facebook', /(^|\.)facebook\.com$/],
  ['x', /(^|\.)(x\.com|twitter\.com|t\.co)$/],
  ['reddit', /(^|\.)reddit\.com$|^com\.reddit\.frontpage$/],
  ['quora', /(^|\.)quora\.com$/],
  ['hackernews', /^news\.ycombinator\.com$/],
  ['producthunt', /(^|\.)producthunt\.com$/],
  ['medium', /(^|\.)medium\.com$/],
  ['devto', /^dev\.to$/],
  ['n8n', /(^|\.)n8n\.io$/],
  ['zapier', /(^|\.)zapier\.com$/],
  ['webtrh', /(^|\.)webtrh\.cz$/],
]
// Our own pages, and the stops of a sign-in or a payment that send people back to us.
const NOT_A_SOURCE = /(^|\.)(impri\.dev|stripe\.com)$|^accounts\.google\.com$|^localhost$/

export function sourceOfReferrer(referrer: string): string | null {
  let host: string
  try {
    host = new URL(referrer).hostname.toLowerCase()
  } catch {
    return null; // no referrer
  }
  if (!host || NOT_A_SOURCE.test(host)) return null
  const known = KNOWN_SITES.find(([, pattern]) => pattern.test(host))
  return `via-${known ? known[0] : 'other'}`
}

/** The outside site: where the app itself was opened from, else `ref` from the link (www/source.js). */
export function readSignupRef(search: string, referrer: string): string | null {
  return sourceOfReferrer(referrer) || new URLSearchParams(search).get('ref') || null
}

/** Body for `POST /signup`: `src` and `ref` included only when present. */
export function signupRequestBody(src: string | null, ref: string | null): string {
  return JSON.stringify({ ...(src ? { src } : {}), ...(ref ? { ref } : {}) })
}
