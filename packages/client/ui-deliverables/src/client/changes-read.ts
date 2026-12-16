/** Decode review summaries and file comparisons served by the Host. */
import type { ChangesDiff, ChangesSummary } from '../changes.ts'

/** A failed review read eligible for retry. */
export type ChangesReadError = 'network' | 'denied' | 'request' | 'missing' | 'error' | 'malformed'

/**
 * Decode a review response without exposing Host error bodies in the UI.
 * @param response - the Host's answer.
 * @param validate - validator for this route's JSON.
 * @returns the validated result or the failure to present for this read.
 */
export async function decodeChanges<T extends ChangesDiff | ChangesSummary>(
  response: Response, validate: (value: unknown) => value is T,
): Promise<T | ChangesReadError> {
  if (response.status === 401) return 'denied'
  const value: unknown = await response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) return undefined
    throw error
  })
  if (validate(value)) {
    if (response.ok) return value
    if ('kind' in value && value.kind === 'unavailable' && 'reason' in value
      && (response.status !== 403 || value.reason === 'denied')) return value
  }
  if (response.status === 403) return 'denied'
  if (response.status === 400 || response.status === 422) return 'request'
  if (response.status === 404) return 'missing'
  return response.ok ? 'malformed' : 'error'
}
