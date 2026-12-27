import type { Action } from '../types'
import { getByDotPath } from './dotPath'

/** An edit that does not fit the type of the value the agent sent. */
export class EditValueError extends Error {}

// Plain decimals only: Number() would also read "0x10" as 16 and "1e3" as 1000, a different amount
// from the one the reviewer meant to type.
const DECIMAL = /^-?\d+(\.\d+)?$/

/**
 * The text a reviewer sees and edits for one editable field. Agents mark numbers, booleans and
 * objects editable too, so those are written out instead of showing as an empty field.
 */
export function toEditText(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value, null, 2)
}

/**
 * Reads the reviewer's text back in the type of the original value: the agent that reads the
 * approved payload expects 2500, not "2500". Throws EditValueError naming the field otherwise.
 */
export function fromEditText(field: string, text: string, original: unknown): unknown {
  if (typeof original === 'number') {
    const trimmed = text.trim()
    const value = Number(trimmed)
    if (!DECIMAL.test(trimmed) || !Number.isFinite(value)) throw new EditValueError(`${field} must be a number`)
    return value
  }
  if (typeof original === 'boolean') {
    const trimmed = text.trim()
    if (trimmed !== 'true' && trimmed !== 'false') throw new EditValueError(`${field} must be true or false`)
    return trimmed === 'true'
  }
  if (typeof original === 'object' && original !== null) {
    try {
      return JSON.parse(text)
    } catch {
      throw new EditValueError(`${field} must be valid JSON`)
    }
  }
  // A string, or a field the agent left null or out: there is no type to keep, and guessing one
  // would turn a reviewer's "007" into 7. The agent gets the text as typed.
  return text
}

/**
 * The edits to send with an approval: only fields whose text differs from what was shown at the
 * start, each in the type the agent sent. A field nobody touched is never sent, so approving as is
 * leaves the payload exactly as the agent proposed it.
 */
export function collectEdits(action: Action, fields: string[], texts: Record<string, string>): Record<string, unknown> {
  const edits: Record<string, unknown> = {}
  for (const field of fields) {
    const original = getByDotPath(action as unknown as Record<string, unknown>, field)
    const text = texts[field] ?? toEditText(original)
    if (text !== toEditText(original)) edits[field] = fromEditText(field, text, original)
  }
  return edits
}
