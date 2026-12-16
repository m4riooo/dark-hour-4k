import { describe, expect, it } from 'vitest';
import { shapeDensity, type DensitySlot, type OffbeatBudgets } from './densityShape';

function slot(partial: Partial<DensitySlot> & { barIndex: number; subIndex: number }): DensitySlot {
  return {
    prominence: 1,
    isDownbeat: false,
    beatInBar: 0,
    drumSalience: 0,
    role: 'melody',
    ...partial,
  };
}

const ALL_TIERS: OffbeatBudgets = [1, 2, 3, 4];

const tier = (barIndex: number) => (barIndex % 4) as 0 | 1 | 2 | 3;

describe('shapeDensity', () => {
  it('never drops the quarter-note pulse, even when the offbeat budget is zero', () => {
    const bar = [
      slot({ barIndex: 0, subIndex: 0, beatInBar: 0, isDownbeat: true }),
      slot({ barIndex: 0, subIndex: 2, beatInBar: 0 }),
      slot({ barIndex: 0, subIndex: 0, beatInBar: 1 }),
      slot({ barIndex: 0, subIndex: 2, beatInBar: 1 }),
      slot({ barIndex: 0, subIndex: 0, beatInBar: 2 }),
      slot({ barIndex: 0, subIndex: 0, beatInBar: 3 }),
    ];

    const shaped = shapeDensity(bar, () => 0, [0, 0, 0, 0]);

    expect(shaped).toHaveLength(4);
    expect(shaped.every((s) => s.subIndex === 0)).toBe(true);
  });

  it('caps offbeats per energy tier and keeps the strongest ones', () => {
    const bar = [
      slot({ barIndex: 0, subIndex: 0, beatInBar: 0, isDownbeat: true, prominence: 5 }),
      slot({ barIndex: 0, subIndex: 2, beatInBar: 0, prominence: 1 }),
      slot({ barIndex: 0, subIndex: 2, beatInBar: 1, prominence: 4 }),
      slot({ barIndex: 0, subIndex: 2, beatInBar: 2, prominence: 2 }),
      slot({ barIndex: 0, subIndex: 2, beatInBar: 3, prominence: 3 }),
    ];

    const shaped = shapeDensity(bar, () => 0, [1, 2, 3, 4]);
    const offbeats = shaped.filter((s) => s.subIndex !== 0);

    expect(offbeats).toHaveLength(1);
    expect(offbeats[0].prominence).toBe(4);
  });

  it('applies a bigger allowance to louder bars', () => {
    const slots = [0, 1].flatMap((barIndex) =>
      [0, 1, 2, 3].map((beatInBar) =>
        slot({ barIndex, subIndex: 2, beatInBar, prominence: beatInBar + 1 })
      )
    );

    const shaped = shapeDensity(slots, (barIndex) => (barIndex === 0 ? 0 : 3), ALL_TIERS);
    const quiet = shaped.filter((s) => s.barIndex === 0);
    const loud = shaped.filter((s) => s.barIndex === 1);

    expect(quiet).toHaveLength(1);
    expect(loud).toHaveLength(4);
  });

  it('keeps one offbeat in a bar that has no quarter slot at all', () => {
    const bar = [
      slot({ barIndex: 0, subIndex: 1, prominence: 1 }),
      slot({ barIndex: 0, subIndex: 3, prominence: 3 }),
    ];

    const shaped = shapeDensity(bar, () => 0, [0, 0, 0, 0]);

    expect(shaped).toHaveLength(1);
    expect(shaped[0].prominence).toBe(3);
  });

  it('keeps every note when the bar is under budget and preserves the time order', () => {
    const slots = [
      slot({ barIndex: 1, subIndex: 0 }),
      slot({ barIndex: 1, subIndex: 2 }),
      slot({ barIndex: 2, subIndex: 0 }),
    ];

    const shaped = shapeDensity(slots, tier, ALL_TIERS);

    expect(shaped).toEqual(slots);
  });

  it('prefers drum hits and downbeats over plain melody offbeats', () => {
    const bar = [
      slot({ barIndex: 0, subIndex: 2, prominence: 1.2, drumSalience: 1.4 }),
      slot({ barIndex: 0, subIndex: 2, prominence: 1.3, isDownbeat: true }),
      slot({ barIndex: 0, subIndex: 2, prominence: 1.35, role: 'melody' }),
    ];

    const shaped = shapeDensity(bar, () => 0, [1, 1, 1, 1]);

    expect(shaped).toHaveLength(1);
    expect(shaped[0].isDownbeat).toBe(true);
  });
});
