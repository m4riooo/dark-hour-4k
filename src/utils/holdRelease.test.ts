import { describe, expect, it } from 'vitest';
import { HOLD_GRACE_MS, resolveHoldRelease } from './holdRelease';

describe('resolveHoldRelease', () => {
  it('completes within the final grace window', () => {
    expect(resolveHoldRelease(1000, 1000)).toBe('complete');
    expect(resolveHoldRelease(1000 - HOLD_GRACE_MS, 1000)).toBe('complete');
    expect(resolveHoldRelease(1500, 1000)).toBe('complete');
  });

  it('misses when released before the halfway point', () => {
    expect(resolveHoldRelease(0, 1000)).toBe('miss');
    expect(resolveHoldRelease(499, 1000)).toBe('miss');
  });

  it('breaks after the halfway point, even before the grace window', () => {
    expect(resolveHoldRelease(500, 1000)).toBe('break');
    expect(resolveHoldRelease(859, 1000)).toBe('break');
  });

  it('treats zero-duration holds as complete', () => {
    expect(resolveHoldRelease(0, 0)).toBe('complete');
  });
});
