import type { SongTrack } from '../types.ts';
import { sanitizeSongTrack } from './songValidation';

const MAGIC = [0x44, 0x48, 0x34, 0x4b] as const; // "DH4K"
const PACKAGE_VERSION = 1;
const MAX_METADATA_BYTES = 32 * 1024 * 1024;

export interface UnpackedSongPackage {
  track: SongTrack;
  audioData: ArrayBuffer | null;
}

/** Checks whether a binary buffer starts with the "DH4K" magic header. */
export function isDh4kBuffer(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 12) return false;
  const view = new Uint8Array(buf, 0, 4);
  return (
    view[0] === MAGIC[0] &&
    view[1] === MAGIC[1] &&
    view[2] === MAGIC[2] &&
    view[3] === MAGIC[3]
  );
}

/**
 * Packs a SongTrack (with all 3 difficulty charts) + optional raw MP3/audio ArrayBuffer
 * into a single compact binary .dh4k Blob for PC <-> iPhone transfer.
 */
export function packSongPackage(track: SongTrack, audioData?: ArrayBuffer | null): Blob {
  const metaJson = JSON.stringify({ track });
  const metaBytes = new TextEncoder().encode(metaJson);
  const audioLen = audioData ? audioData.byteLength : 0;

  const totalLen = 12 + metaBytes.byteLength + audioLen;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);

  out[0] = MAGIC[0];
  out[1] = MAGIC[1];
  out[2] = MAGIC[2];
  out[3] = MAGIC[3];
  view.setUint32(4, PACKAGE_VERSION, true);
  view.setUint32(8, metaBytes.byteLength, true);

  out.set(metaBytes, 12);
  if (audioData && audioLen > 0) {
    out.set(new Uint8Array(audioData), 12 + metaBytes.byteLength);
  }

  return new Blob([out], { type: 'application/octet-stream' });
}

/** Unpacks a .dh4k binary ArrayBuffer back into the SongTrack and raw audio ArrayBuffer. */
export function unpackSongPackage(buf: ArrayBuffer): UnpackedSongPackage {
  if (!isDh4kBuffer(buf)) {
    throw new Error('Arquivo inválido: não é um pacote .dh4k.');
  }

  const view = new DataView(buf);
  const version = view.getUint32(4, true);
  if (version !== PACKAGE_VERSION) {
    throw new Error(`Versão de pacote não suportada (${version}).`);
  }

  const metaLen = view.getUint32(8, true);
  if (metaLen <= 0 || metaLen > MAX_METADATA_BYTES || 12 + metaLen > buf.byteLength) {
    throw new Error('Pacote .dh4k corrompido.');
  }

  const metaBytes = new Uint8Array(buf, 12, metaLen);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(metaBytes));
  } catch {
    throw new Error('Metadados do pacote .dh4k inválidos.');
  }
  if (typeof parsed !== 'object' || parsed === null || !('track' in parsed)) {
    throw new Error('Metadados do pacote .dh4k inválidos.');
  }

  // Sanitizes ids/notes/colors so a malformed package can never crash the stage.
  const track = sanitizeSongTrack((parsed as { track: unknown }).track);

  const audioOffset = 12 + metaLen;
  const audioData =
    audioOffset < buf.byteLength ? buf.slice(audioOffset) : null;

  return {
    track,
    audioData,
  };
}
