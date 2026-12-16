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

/** Body for `POST /signup`: `src` included only when present. */
export function signupRequestBody(src: string | null): string {
  return JSON.stringify(src ? { src } : {})
}
