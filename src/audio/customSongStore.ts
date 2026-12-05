import { SongTrack } from '../types';

const DB_NAME = 'p3r-dark-hour-beat-db';
const DB_VERSION = 1;
const STORE_SONGS = 'custom_songs';

export interface StoredCustomSong {
  track: SongTrack;
  audioData: ArrayBuffer;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_SONGS)) {
        db.createObjectStore(STORE_SONGS, { keyPath: 'track.id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveCustomSongToDb(track: SongTrack, audioData: ArrayBuffer): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SONGS, 'readwrite');
    tx.objectStore(STORE_SONGS).put({ track, audioData } satisfies StoredCustomSong);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function updateCustomSongTrack(track: SongTrack): Promise<void> {
  const db = await openDb();
  const existing = await getCustomSongById(track.id);
  if (!existing) return;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SONGS, 'readwrite');
    tx.objectStore(STORE_SONGS).put({ track, audioData: existing.audioData } satisfies StoredCustomSong);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadAllCustomSongsFull(): Promise<StoredCustomSong[]> {
  try {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_SONGS, 'readonly');
      const req = tx.objectStore(STORE_SONGS).getAll();
      req.onsuccess = () => {
        resolve((req.result as StoredCustomSong[]) || []);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function getCustomSongById(id: string): Promise<StoredCustomSong | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SONGS, 'readonly');
    const req = tx.objectStore(STORE_SONGS).get(id);
    req.onsuccess = () => resolve((req.result as StoredCustomSong) || null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteCustomSongFromDb(id: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SONGS, 'readwrite');
    tx.objectStore(STORE_SONGS).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
