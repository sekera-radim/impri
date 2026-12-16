import { describe, it, expect } from 'vitest'
import { readSignupSrc, signupRequestBody } from '../src/utils/signupSrc'

describe('readSignupSrc', () => {
  it('reads src from the query string', () => {
    expect(readSignupSrc('?signup=1&src=%2Fdocs%2Fquickstart')).toBe('/docs/quickstart')
  })

  it('returns null when src is absent', () => {
    expect(readSignupSrc('?signup=1')).toBeNull()
  })

  it('returns null for an empty query string', () => {
    expect(readSignupSrc('')).toBeNull()
  })
})

describe('signupRequestBody', () => {
  it('includes src when present', () => {
    expect(signupRequestBody('/docs/quickstart')).toBe(JSON.stringify({ src: '/docs/quickstart' }))
  })

  it('omits src when null', () => {
    expect(signupRequestBody(null)).toBe('{}')
  })

  it('omits src when empty string', () => {
    expect(signupRequestBody('')).toBe('{}')
  })
})
