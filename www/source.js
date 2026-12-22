// Which outside site a visitor came from, by name, handed to the sign-up through the URL alone: no
// cookie, no localStorage/sessionStorage, no request of its own (see docs/privacy.md). It is added
// as `ref=via-<name>` to the links into the app and to the other pages of this site, so it survives
// reading a second page before signing up. ui/src/utils/signupSrc.ts reads it.
(function () {
  'use strict';

  var APP_ORIGIN = 'https://app.impri.dev';

  // The outside site a visitor came from, by name and only from this list. The full address is never
  // read further than its host, and a host that is not listed becomes "via-other": it could be a
  // company's intranet or webmail, which would say more about the person than about our marketing.
  // First match wins, so a narrower host stands before the wider one (gemini.google.com, google).
  var KNOWN_SITES = [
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
  ];
  // Our own pages, and the stops of a sign-in or a payment that send people back to us.
  var NOT_A_SOURCE = /(^|\.)(impri\.dev|stripe\.com)$|^accounts\.google\.com$|^localhost$/;

  function sourceOfReferrer(referrer) {
    var host;
    try {
      host = new URL(referrer).hostname.toLowerCase();
    } catch (e) {
      return null; // no referrer
    }
    if (!host || NOT_A_SOURCE.test(host)) return null;
    for (var i = 0; i < KNOWN_SITES.length; i++) {
      if (KNOWN_SITES[i][1].test(host)) return 'via-' + KNOWN_SITES[i][0];
    }
    return 'via-other';
  }

  // The site named by the referrer, else the name an earlier page of ours put into the URL. In that
  // order: a copied address must not credit its first visitor's source with everybody who opens it.
  function sourceOfVisit(search, referrer) {
    var carried = new URLSearchParams(search || '').get('ref') || '';
    return sourceOfReferrer(referrer) || (/^via-[a-z0-9]{1,20}$/.test(carried) ? carried : null);
  }

  // The name has done its work once the links carry it, so it leaves the address bar (and with it
  // every address someone copies). Nothing else in the URL changes.
  function withoutCarriedRef(href) {
    var url = new URL(href);
    if (!/^via-/.test(url.searchParams.get('ref') || '')) return href;
    url.searchParams.delete('ref');
    return url.toString();
  }

  function cleanAddressBar() {
    var clean = withoutCarriedRef(window.location.href);
    if (clean !== window.location.href) window.history.replaceState(window.history.state, '', clean);
  }

  // Links to other hosts, mailto: and "#fragment" links come back unchanged, and so does a link that
  // already carries a ref.
  function withRef(href, ref, baseHref) {
    if (!href || href.charAt(0) === '#') return href;
    var url;
    try {
      url = new URL(href, baseHref);
    } catch (e) {
      return href;
    }
    if (url.origin !== APP_ORIGIN && url.origin !== new URL(baseHref).origin) return href;
    if (url.searchParams.has('ref')) return href;
    url.searchParams.set('ref', ref);
    return url.toString();
  }

  function run() {
    var ref = sourceOfVisit(window.location.search, document.referrer);
    if (!ref) return;
    document.querySelectorAll('a[href]').forEach(function (a) {
      var href = a.getAttribute('href');
      var next = withRef(href, ref, window.location.href);
      if (next !== href) a.setAttribute('href', next);
    });
    cleanAddressBar();
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined') run();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { sourceOfReferrer: sourceOfReferrer, withRef: withRef, sourceOfVisit: sourceOfVisit, withoutCarriedRef: withoutCarriedRef };
  }
})();
