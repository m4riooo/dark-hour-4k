/**
 * Thin out offbeat notes (8ths/16ths) per bar without ever starving the quarter-note pulse.
 *
 * Auto-charts must keep the beat: dropping whole bars to "breathe" makes melodic intros feel
 * empty and stretches the survivors into long holds (tapping along registers nothing). So the
 * quarter slots are always kept and only the offbeats are rationed by the bar's energy tier.
 */
export interface DensitySlot {
  subIndex: number;
  barIndex: number;
  prominence: number;
  isDownbeat: boolean;
  beatInBar: number;
  drumSalience: number;
  role: string;
}

/** Offbeat allowance per energy tier (0 = quietest, 3 = loudest). */
export type OffbeatBudgets = [number, number, number, number];

function offbeatPriority(slot: DensitySlot): number {
  let score = slot.prominence;
  if (slot.isDownbeat) score += 0.35;
  if (slot.beatInBar === 2) score += 0.1;
  if (slot.role !== 'melody') score += 0.15;
  if (slot.drumSalience >= 1.05) score += 0.18;
  return score;
}

export function shapeDensity<T extends DensitySlot>(
  slots: T[],
  tierOf: (barIndex: number) => 0 | 1 | 2 | 3,
  budgets: OffbeatBudgets
): T[] {
  const byBar = new Map<number, T[]>();
  for (const slot of slots) {
    const list = byBar.get(slot.barIndex);
    if (list) list.push(slot);
    else byBar.set(slot.barIndex, [slot]);
  }

  const keep = new Set<T>();
  for (const [barIndex, barSlots] of byBar) {
    const quarters = barSlots.filter((s) => s.subIndex === 0);
    const cap = budgets[tierOf(barIndex)];
    let offbeats = barSlots.filter((s) => s.subIndex !== 0);
    if (offbeats.length > cap) {
      offbeats = offbeats
        .slice()
        .sort((a, b) => offbeatPriority(b) - offbeatPriority(a))
        .slice(0, Math.max(quarters.length > 0 ? 0 : 1, cap));
    }
    for (const s of quarters) keep.add(s);
    for (const s of offbeats) keep.add(s);
  }

  return slots.filter((s) => keep.has(s));
}
