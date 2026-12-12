import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ResultScreen } from './ResultScreen';
import { sanitizeSongTrack } from '../utils/songValidation';
import type { PlayResult } from '../types';

const song = sanitizeSongTrack({
  id: 'builtin-ambush',
  charts: { normal: [{ id: 'n1', timeMs: 1000, lane: 0, type: 'tap' }] },
});

function renderResult(overrides: Partial<PlayResult> = {}): string {
  const result: PlayResult = {
    song,
    difficulty: 'normal',
    score: 123456,
    maxCombo: 42,
    counts: { PERFECT: 10, GREAT: 2, GOOD: 1, MISS: 0 },
    accuracy: 97.5,
    rank: 'S',
    fullCombo: true,
    avgTimingOffsetMs: 3,
    theurgiesTriggered: 1,
    shiftsTriggered: 2,
    cleared: true,
    ...overrides,
  };

  return renderToStaticMarkup(
    <ResultScreen result={result} isNewRecord={false} onReplay={() => {}} onMenu={() => {}} />
  );
}

describe('ResultScreen', () => {
  it('shows the hold break count when holds were broken', () => {
    const html = renderResult({ holdBreaks: 3, fullCombo: false });

    expect(html).toContain('HOLD BREAK');
    expect(html).toContain('3×');
    expect(html).not.toContain('FULL COMBO');
  });

  it('omits the hold break line when no hold was broken', () => {
    expect(renderResult({ holdBreaks: 0 })).not.toContain('HOLD BREAK');
    expect(renderResult({})).not.toContain('HOLD BREAK');
  });

  it('still shows the full combo badge for a clean run', () => {
    expect(renderResult({ fullCombo: true })).toContain('FULL COMBO');
  });
});
