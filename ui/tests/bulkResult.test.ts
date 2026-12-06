import { describe, it, expect } from 'vitest'
import { bulkSuccessMessage } from '../src/utils/bulkResult'

describe('bulkSuccessMessage', () => {
  it('says "rejected" after a bulk rejection', () => {
    expect(bulkSuccessMessage(1, 'reject')).toBe('1 action rejected successfully.')
  })

  it('says "approved" after a bulk approval', () => {
    expect(bulkSuccessMessage(3, 'approve')).toBe('3 actions approved successfully.')
  })
})
