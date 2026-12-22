import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const code = readFileSync(new URL('../www/source.js', import.meta.url), 'utf8');
const sandbox = { module: { exports: {} }, URL, URLSearchParams };
vm.runInNewContext(code, sandbox);
const { sourceOfReferrer, withRef, sourceOfVisit, withoutCarriedRef } = sandbox.module.exports;

test('a referrer becomes the name of a known site, and nothing more than "other" elsewhere', () => {
  for (const [referrer, expected] of [
    ['https://www.google.com/', 'via-google'],
    ['https://gemini.google.com/app/1', 'via-gemini'],
    ['https://chatgpt.com/', 'via-chatgpt'],
    ['https://github.com/someone/private-repo', 'via-github'],
    ['https://mail.google.com/mail/u/0', 'via-other'],
    ['https://intranet.acme.example/people/jane', 'via-other'],
    ['https://accounts.google.com/', null],
    ['https://impri.dev/docs', null],
    ['https://app.impri.dev/', null],
    ['', null],
  ]) assert.equal(sourceOfReferrer(referrer), expected, referrer);
});

test('only links into the app and within the site carry it', () => {
  const page = 'https://impri.dev/docs/quickstart';
  assert.equal(
    withRef('https://app.impri.dev/?signup=1&src=%2Fdocs%2Fquickstart', 'via-google', page),
    'https://app.impri.dev/?signup=1&src=%2Fdocs%2Fquickstart&ref=via-google',
  );
  assert.equal(withRef('/pricing#team', 'via-google', page), 'https://impri.dev/pricing?ref=via-google#team');
  for (const same of ['#how', 'mailto:a@b.cz', 'https://github.com/x', '/pricing?ref=partner']) {
    assert.equal(withRef(same, 'via-google', page), same);
  }
});

test('the app keeps the same list', () => {
  const list = (path) =>
    readFileSync(new URL(path, import.meta.url), 'utf8').match(/^\s*\['[a-z0-9]+', \/.*\/\],$/gm).map((l) => l.trim());
  assert.ok(list('../www/source.js').length > 25);
  assert.deepEqual(list('../ui/src/utils/signupSrc.ts'), list('../www/source.js'));
});

test('the referrer wins over the name in the URL, and the address bar is left without it', () => {
  assert.equal(sourceOfVisit('?ref=via-google', 'https://www.reddit.com/'), 'via-reddit');
  assert.equal(sourceOfVisit('?ref=via-google', 'https://impri.dev/pricing'), 'via-google');
  assert.equal(sourceOfVisit('?ref=jan-novak', ''), null);
  assert.equal(sourceOfVisit('', 'android-app://com.google.android.googlequicksearchbox/'), 'via-google');
  assert.equal(sourceOfVisit('', 'https://m365.cloud.microsoft/chat'), 'via-copilot');
  assert.equal(withoutCarriedRef('https://impri.dev/a?x=1&ref=via-google#b'), 'https://impri.dev/a?x=1#b');
  assert.equal(withoutCarriedRef('https://impri.dev/a?ref=partner'), 'https://impri.dev/a?ref=partner');
});

test('the server stores exactly the names of the list', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const names = [...read('../www/source.js').matchAll(/^ {4}\['([a-z0-9]+)', \//gm)].map((m) => m[1]);
  const stored = [...read('../server/src/auth.ts').match(/SIGNUP_SITES = new Set\(\[([^\]]+)\]/)[1].matchAll(/'([a-z0-9]+)'/g)].map((m) => m[1]);
  assert.deepEqual(stored, [...names, 'other']);
});
