export type FourKeybinds = [string, string, string, string];

export const DEFAULT_KEYBINDS: FourKeybinds = ['KeyD', 'KeyF', 'KeyJ', 'KeyK'];

export const KEYBIND_PRESETS: { label: string; keys: FourKeybinds }[] = [
  { label: 'D F J K', keys: ['KeyD', 'KeyF', 'KeyJ', 'KeyK'] },
  { label: 'A S K L', keys: ['KeyA', 'KeyS', 'KeyK', 'KeyL'] },
  { label: 'Z X , .', keys: ['KeyZ', 'KeyX', 'Comma', 'Period'] },
  { label: 'Q W O P', keys: ['KeyQ', 'KeyW', 'KeyO', 'KeyP'] },
];

const SPECIAL_LABELS: Record<string, string> = {
  Space: 'SPC',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Minus: '-',
  Equal: '=',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ShiftLeft: 'LSH',
  ShiftRight: 'RSH',
};

/** Formats a KeyboardEvent.code (e.g. "KeyD", "Comma", "ArrowLeft") into a short pad label. */
export function formatKeyLabel(code: string): string {
  if (!code) return '?';
  if (SPECIAL_LABELS[code]) return SPECIAL_LABELS[code];
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return `N${code.slice(6)}`;
  return code.slice(0, 3).toUpperCase();
}
