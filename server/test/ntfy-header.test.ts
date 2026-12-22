import { expect, it } from 'vitest';
import { ntfyHeader } from '../src/notify.js';

it('makes any title a header fetch accepts, and leaves plain ones readable', () => {
  expect(ntfyHeader('Deploy\r\nX-Evil: 1')).toBe('Deploy X-Evil: 1');
  const encoded = ntfyHeader('Schválit článek 🚀');
  expect(() => new Headers({ Title: encoded })).not.toThrow();
  expect(Buffer.from(encoded.slice('=?UTF-8?B?'.length, -2), 'base64').toString('utf8')).toBe('Schválit článek 🚀');
});
