// Run: node --test scripts/signup-link.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signupHref, withSignupSrc } from './signup-link.mjs';

test('signupHref builds an HTML-attribute-safe link with the encoded path', () => {
  assert.equal(
    signupHref('/docs/quickstart'),
    'https://app.impri.dev/?signup=1&amp;src=%2Fdocs%2Fquickstart',
  );
});

test('signupHref encodes a nested path correctly', () => {
  assert.equal(
    signupHref('/use-cases/overnight-coding-agent'),
    'https://app.impri.dev/?signup=1&amp;src=%2Fuse-cases%2Fovernight-coding-agent',
  );
});

test('signupHref rejects a path that is not site-relative', () => {
  assert.throws(() => signupHref('https://evil.example/'));
  assert.throws(() => signupHref('docs/quickstart'));
});

test('withSignupSrc rewrites every hardcoded signup link to carry src', () => {
  const html = '<a href="https://app.impri.dev/?signup=1">Start free</a>';
  assert.equal(
    withSignupSrc(html, '/docs/billing'),
    '<a href="https://app.impri.dev/?signup=1&amp;src=%2Fdocs%2Fbilling">Start free</a>',
  );
});

test('withSignupSrc leaves unrelated links untouched', () => {
  const html = '<a href="https://app.impri.dev">Inbox</a>';
  assert.equal(withSignupSrc(html, '/docs/quickstart'), html);
});
