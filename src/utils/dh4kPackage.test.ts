import { describe, expect, it } from 'vitest';
import { isDh4kBuffer, packSongPackage, unpackSongPackage } from './dh4kPackage';
import { sanitizeSongTrack } from './songValidation';

function makeTrack(id = 'builtin-ambush') {
  return sanitizeSongTrack({
    id,
    title: 'MIDNIGHT AMBUSH',
    bpm: 128,
    durationSec: 55,
    isCustom: false,
    charts: {
      normal: [{ id: 'n1', timeMs: 1000, lane: 0, type: 'tap' }],
      hard: [{ id: 'h1', timeMs: 2000, lane: 1, type: 'hold', durationMs: 900 }],
      merciless: [{ id: 'm1', timeMs: 3000, lane: 2, type: 'shift' }],
    },
  });
}

function craftPackage(meta: string, audioBytes = new Uint8Array(0)): ArrayBuffer {
  const metaBytes = new TextEncoder().encode(meta);
  const out = new Uint8Array(12 + metaBytes.byteLength + audioBytes.byteLength);
  const view = new DataView(out.buffer);
  out.set([0x44, 0x48, 0x34, 0x4b], 0); // DH4K
  view.setUint32(4, 1, true);
  view.setUint32(8, metaBytes.byteLength, true);
  out.set(metaBytes, 12);
  out.set(audioBytes, 12 + metaBytes.byteLength);
  return out.buffer;
}

async function toArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  return blob.arrayBuffer();
}

describe('isDh4kBuffer', () => {
  it('detects the DH4K magic header', async () => {
    const packed = await toArrayBuffer(packSongPackage(makeTrack()));
    expect(isDh4kBuffer(packed)).toBe(true);
  });

  it('rejects short or foreign buffers', () => {
    expect(isDh4kBuffer(new ArrayBuffer(4))).toBe(false);
    expect(isDh4kBuffer(new TextEncoder().encode('not a package').buffer)).toBe(false);
  });
});

describe('dh4k package roundtrip', () => {
  it('preserves track metadata, charts and raw audio bytes', async () => {
    const audio = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]);
    const packed = await toArrayBuffer(packSongPackage(makeTrack('custom-42'), audio.buffer));

    const unpacked = unpackSongPackage(packed);

    expect(unpacked.track.id).toBe('custom-42');
    expect(unpacked.track.title).toBe('MIDNIGHT AMBUSH');
    expect(unpacked.track.charts.merciless[0]).toMatchObject({ lane: 2, type: 'shift' });
    expect(unpacked.audioData).not.toBeNull();
    expect(new Uint8Array(unpacked.audioData!)).toEqual(audio);
  });

  it('returns null audio when the package only carries metadata', async () => {
    const packed = await toArrayBuffer(packSongPackage(makeTrack()));
    const unpacked = unpackSongPackage(packed);

    expect(unpacked.audioData).toBeNull();
  });

  it('sanitizes invalid notes instead of importing them', async () => {
    const packed = craftPackage(
      JSON.stringify({
        track: {
          id: 'builtin-ambush',
          charts: {
            normal: [
              { id: 'ok', timeMs: 1000, lane: 0, type: 'tap' },
              { id: 'bad-lane', timeMs: 1000, lane: 9, type: 'tap' },
              { id: 'bad-time', timeMs: 'soon', lane: 1, type: 'tap' },
            ],
          },
        },
      })
    );

    const unpacked = unpackSongPackage(packed);

    expect(unpacked.track.charts.normal).toHaveLength(1);
    expect(unpacked.track.charts.normal[0].id).toBe('ok');
  });
});

describe('dh4k package validation', () => {
  it('rejects unsupported versions', async () => {
    const packed = await toArrayBuffer(packSongPackage(makeTrack()));
    new DataView(packed).setUint32(4, 99, true);

    expect(() => unpackSongPackage(packed)).toThrow(/não suportada/i);
  });

  it('rejects truncated metadata', () => {
    const buf = new Uint8Array(17);
    buf.set([0x44, 0x48, 0x34, 0x4b], 0);
    const view = new DataView(buf.buffer);
    view.setUint32(4, 1, true);
    view.setUint32(8, 999, true);

    expect(() => unpackSongPackage(buf.buffer)).toThrow(/corrompido/i);
  });

  it('rejects invalid JSON metadata', () => {
    const packed = craftPackage('not-json');

    expect(() => unpackSongPackage(packed)).toThrow(/inválidos/i);
  });

  it('rejects metadata without a track object', () => {
    expect(() => unpackSongPackage(craftPackage(JSON.stringify({ charts: {} })))).toThrow(
      /inválidos/i
    );
  });

  it('rejects tracks with unsafe ids', () => {
    const packed = craftPackage(
      JSON.stringify({
        track: {
          id: '../evil',
          charts: { normal: [{ id: 'n', timeMs: 1000, lane: 0, type: 'tap' }] },
        },
      })
    );

    expect(() => unpackSongPackage(packed)).toThrow(/Identificador/i);
  });
});
