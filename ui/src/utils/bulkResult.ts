// A typed mapping instead of `${verdict}d`, which turned "reject" into "rejectd".
const PAST_TENSE = { approve: 'approved', reject: 'rejected' } as const

/** Toast text after a bulk decision in which every selected action succeeded. */
export function bulkSuccessMessage(count: number, verdict: 'approve' | 'reject'): string {
  return `${count} action${count !== 1 ? 's' : ''} ${PAST_TENSE[verdict]} successfully.`
}
