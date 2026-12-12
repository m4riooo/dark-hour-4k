export type HoldReleaseOutcome = 'complete' | 'miss' | 'break';

/** Releasing inside the final 140 ms lets the hold finish normally. */
export const HOLD_GRACE_MS = 140;

/**
 * Decides what happens when the player releases a hold early.
 * - `complete`: inside the grace window, the hold finishes normally.
 * - `miss`: released before half the body was performed, so it counts as MISS.
 * - `break`: released after the halfway point; combo breaks and points are lost.
 */
export function resolveHoldRelease(elapsedMs: number, durationMs: number): HoldReleaseOutcome {
  if (durationMs <= 0) return 'complete';
  const remainingMs = durationMs - elapsedMs;
  if (remainingMs <= HOLD_GRACE_MS) return 'complete';
  if (elapsedMs < durationMs * 0.5) return 'miss';
  return 'break';
}
