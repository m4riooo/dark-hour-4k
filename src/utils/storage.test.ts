import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readJson, writeJson } from './storage';

function createFakeStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => data.clear(),
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  } as Storage;
}

describe('storage helpers', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createFakeStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('round-trips JSON values', () => {
    const value = { score: 1234, tags: ['a', 'b'], nested: { ok: true } };

    expect(writeJson('key', value)).toBe(true);
    expect(readJson('key', null)).toEqual(value);
  });

  it('returns the fallback when the key is missing', () => {
    expect(readJson('missing', { fallback: true })).toEqual({ fallback: true });
  });

  it('returns the fallback for corrupted JSON', () => {
    localStorage.setItem('broken', '{"score":');
    expect(readJson('broken', { score: 0 })).toEqual({ score: 0 });
  });

  it('does not throw when reading is blocked', () => {
    vi.stubGlobal('localStorage', {
      ...createFakeStorage(),
      getItem: () => {
        throw new Error('blocked');
      },
    });

    expect(readJson('key', 'safe')).toBe('safe');
  });

  it('returns false when writing fails (quota / private mode)', () => {
    vi.stubGlobal('localStorage', {
      ...createFakeStorage(),
      setItem: () => {
        throw new Error('quota');
      },
    });

    expect(writeJson('key', { big: true })).toBe(false);
  });
});
