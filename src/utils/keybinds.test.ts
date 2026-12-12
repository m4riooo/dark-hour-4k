import { describe, expect, it } from 'vitest';
import { DEFAULT_KEYBINDS, KEYBIND_PRESETS, formatKeyLabel } from './keybinds';

describe('formatKeyLabel', () => {
  it('maps special keys to short pad labels', () => {
    expect(formatKeyLabel('Space')).toBe('SPC');
    expect(formatKeyLabel('Comma')).toBe(',');
    expect(formatKeyLabel('ArrowLeft')).toBe('←');
    expect(formatKeyLabel('ShiftRight')).toBe('RSH');
  });

  it('strips common code prefixes', () => {
    expect(formatKeyLabel('KeyD')).toBe('D');
    expect(formatKeyLabel('Digit4')).toBe('4');
    expect(formatKeyLabel('Numpad7')).toBe('N7');
  });

  it('falls back to a 3-letter uppercase label', () => {
    expect(formatKeyLabel('F13')).toBe('F13');
    expect(formatKeyLabel('')).toBe('?');
  });
});

describe('keybind presets', () => {
  it('starts with the default D F J K layout', () => {
    expect(KEYBIND_PRESETS[0].keys).toEqual(DEFAULT_KEYBINDS);
  });

  it('only exposes four-key layouts', () => {
    for (const preset of KEYBIND_PRESETS) {
      expect(preset.keys).toHaveLength(4);
      expect(preset.label.length).toBeGreaterThan(0);
    }
  });
});
