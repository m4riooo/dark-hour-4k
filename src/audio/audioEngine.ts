import { HitSoundMode, Judgment, SongTrack } from '../types';
import { getCustomSongById } from './customSongStore';
import { renderPresetAudioSync } from './synthGenerator';

/** Converts 0..1 UI slider into natural perceptual loudness (dB-like curve). */
function toPerceptualGain(vol: number, headroom: number): number {
  const clamped = Math.max(0, Math.min(1, vol));
  if (clamped <= 0.005) return 0;
  return headroom * Math.pow(clamped, 2.35);
}

/** Keeps decoded PCM under a mobile-friendly budget (~1 min stereo at 44.1kHz ≈ 21 MB). */
const MAX_CACHED_AUDIO_BYTES = 96 * 1024 * 1024;

function audioBufferBytes(buffer: AudioBuffer): number {
  return buffer.length * buffer.numberOfChannels * 4;
}

/** Detects the real container so Blob previews work on Safari (WAV/M4A are not MP3). */
function sniffAudioMime(raw: ArrayBuffer): string {
  const len = Math.min(12, raw.byteLength);
  if (len >= 4) {
    const h = new Uint8Array(raw, 0, len);
    if (h[0] === 0x49 && h[1] === 0x44 && h[2] === 0x33) return 'audio/mpeg'; // "ID3"
    if (h[0] === 0x52 && h[1] === 0x49 && h[2] === 0x46 && h[3] === 0x46) return 'audio/wav'; // "RIFF"
    if (h[0] === 0x4f && h[1] === 0x67 && h[2] === 0x67 && h[3] === 0x53) return 'audio/ogg'; // "OggS"
    if (len >= 8 && h[4] === 0x66 && h[5] === 0x74 && h[6] === 0x79 && h[7] === 0x70) {
      return 'audio/mp4'; // "ftyp" (M4A/AAC)
    }
    if (h[0] === 0xff && (h[1] & 0xe0) === 0xe0) return 'audio/mpeg'; // MPEG frame sync
  }
  return 'audio/mpeg';
}

class P3RAudioEngine {
  private ctx: AudioContext | null = null;
  private musicGain: GainNode | null = null;
  private sfxGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private freqData: Uint8Array<ArrayBuffer> = new Uint8Array(64);

  // Pre-rendered studio-clean, non-tonal percussive hit buffers (zero pitch clash with music!)
  private softTickBuf: AudioBuffer | null = null;
  private crispTapBuf: AudioBuffer | null = null;
  private shimmerBuf: AudioBuffer | null = null;

  private currentSource: AudioBufferSourceNode | null = null;
  private currentBuffer: AudioBuffer | null = null;
  private bufferCache = new Map<string, AudioBuffer>();
  private inFlightLoads = new Map<string, Promise<AudioBuffer>>();
  private playbackGeneration = 0;

  private previewBlobUrls = new Map<string, string>();
  private htmlPreviewEl: HTMLAudioElement | null = null;
  private previewStopTimer: number | null = null;

  private anchorCtxSec = 0;
  private anchorSongSec = 0;
  private pauseOffsetSec = 0;
  private playbackRate = 1.0;
  private playing = false;
  private musicVolume = 0.5;
  private sfxVolume = 0.6;
  private hitSoundMode: HitSoundMode = 'soft';
  private onEndedCallback: (() => void) | null = null;

  public ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });

      this.musicGain = this.ctx.createGain();
      this.musicGain.gain.value = toPerceptualGain(this.musicVolume, 0.5);

      this.sfxGain = this.ctx.createGain();
      this.sfxGain.gain.value = toPerceptualGain(this.sfxVolume, 0.72);

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 128;
      this.analyser.smoothingTimeConstant = 0.78;
      this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

      this.musicGain.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
      this.sfxGain.connect(this.ctx.destination);

      this.buildTactileHitBuffers(this.ctx);
    }

    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  /**
   * Synthesizes neutral, unpitched 15ms percussive micro-transients (like osu! soft-hitnormal / Project SEKAI tap)
   * so hitting notes NEVER produces ugly laser/beep pitches over the song!
   */
  private buildTactileHitBuffers(ctx: AudioContext): void {
    const sr = ctx.sampleRate;

    // 1. Soft Velvet Drum-Stick / Felt Tap (16ms, warm & unobtrusive)
    const softLen = Math.floor(sr * 0.022);
    this.softTickBuf = ctx.createBuffer(1, softLen, sr);
    const sd = this.softTickBuf.getChannelData(0);
    let lp = 0;
    for (let i = 0; i < softLen; i++) {
      const t = i / sr;
      const white = Math.random() * 2 - 1;
      lp = lp * 0.72 + white * 0.28; // warm filtered transient
      // Tiny 180Hz muted drum skin thump (decays in 6ms, zero tonal ring) + soft air click
      const thump = Math.sin(2 * Math.PI * 190 * t * Math.exp(-t * 180)) * Math.exp(-t * 320);
      const click = lp * Math.exp(-t * 260);
      sd[i] = (thump * 0.45 + click * 0.55) * 0.34;
    }

    // 2. Crisp Mechanical / Tambourine Chick (20ms, clean rhythm-arcade snap)
    const crispLen = Math.floor(sr * 0.024);
    this.crispTapBuf = ctx.createBuffer(1, crispLen, sr);
    const cd = this.crispTapBuf.getChannelData(0);
    let prev = 0;
    for (let i = 0; i < crispLen; i++) {
      const t = i / sr;
      const white = Math.random() * 2 - 1;
      const hp = white - prev * 0.85;
      prev = white;
      const wood = Math.sin(2 * Math.PI * 320 * t * Math.exp(-t * 140)) * Math.exp(-t * 350);
      cd[i] = (hp * Math.exp(-t * 230) * 0.45 + wood * 0.45) * 0.4;
    }

    // 3. Unpitched Crystalline Air Shimmer for Shift / Theurgy (zero chords to clash with music key!)
    const shimLen = Math.floor(sr * 0.18);
    this.shimmerBuf = ctx.createBuffer(1, shimLen, sr);
    const shd = this.shimmerBuf.getChannelData(0);
    let p1 = 0;
    for (let i = 0; i < shimLen; i++) {
      const t = i / sr;
      const w = Math.random() * 2 - 1;
      const high = w - p1;
      p1 = w;
      const env = Math.min(1, t / 0.008) * Math.exp(-t * 18);
      shd[i] = high * env * 0.22;
    }
  }

  public unlockOnUserGesture(): void {
    const ctx = this.ensureContext();
    try {
      const silent = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = silent;
      src.connect(ctx.destination);
      src.start(0);
    } catch {
      // ignore
    }
  }

  public registerCustomBlob(songId: string, rawData: ArrayBuffer, mimeType?: string): void {
    if (this.previewBlobUrls.has(songId)) return;
    const safeMime =
      mimeType && mimeType.startsWith('audio/') ? mimeType : sniffAudioMime(rawData);
    const blob = new Blob([rawData], { type: safeMime });
    this.previewBlobUrls.set(songId, URL.createObjectURL(blob));
  }

  public revokeCustomBlob(songId: string): void {
    const url = this.previewBlobUrls.get(songId);
    if (url) {
      URL.revokeObjectURL(url);
      this.previewBlobUrls.delete(songId);
    }
    this.bufferCache.delete(songId);
  }

  public warmSongInBackground(song: SongTrack): void {
    if (this.bufferCache.has(song.id) || this.inFlightLoads.has(song.id)) return;
    this.prepareSongBuffer(song).catch(() => {});
  }

  public setAudioPreferences(musicVol: number, sfxVol: number, hitMode: HitSoundMode): void {
    this.musicVolume = musicVol;
    this.sfxVolume = sfxVol;
    this.hitSoundMode = hitMode;
    const mGain = toPerceptualGain(musicVol, 0.5);
    const sGain = toPerceptualGain(sfxVol, 0.72);
    if (this.musicGain && this.ctx) {
      this.musicGain.gain.setTargetAtTime(mGain, this.ctx.currentTime, 0.015);
    }
    if (this.sfxGain && this.ctx) {
      this.sfxGain.gain.setTargetAtTime(sGain, this.ctx.currentTime, 0.015);
    }
    if (this.htmlPreviewEl) this.htmlPreviewEl.volume = Math.min(1, mGain * 1.4);
  }

  public setVolumes(musicVol: number, sfxVol: number): void {
    this.setAudioPreferences(musicVol, sfxVol, this.hitSoundMode);
  }

  public async decodeAudioArrayBuffer(raw: ArrayBuffer): Promise<AudioBuffer> {
    const ctx = this.ensureContext();
    const copy = raw.slice(0);
    return ctx.decodeAudioData(copy);
  }

  public cacheBuffer(songId: string, buffer: AudioBuffer): void {
    this.cacheSongBuffer(songId, buffer);
  }

  private cacheSongBuffer(songId: string, buffer: AudioBuffer): void {
    const existing = this.bufferCache.get(songId);
    if (existing === buffer) {
      // Refresh LRU position without re-triggering eviction.
      this.bufferCache.delete(songId);
      this.bufferCache.set(songId, buffer);
      return;
    }
    this.bufferCache.delete(songId);
    this.bufferCache.set(songId, buffer);
    this.trimBufferCache();
  }

  private getCachedBuffer(songId: string): AudioBuffer | undefined {
    const buffer = this.bufferCache.get(songId);
    if (buffer) {
      // Map insertion order is our LRU order.
      this.bufferCache.delete(songId);
      this.bufferCache.set(songId, buffer);
    }
    return buffer;
  }

  private trimBufferCache(): void {
    let total = 0;
    for (const buffer of this.bufferCache.values()) total += audioBufferBytes(buffer);
    if (total <= MAX_CACHED_AUDIO_BYTES) return;
    for (const [id, buffer] of this.bufferCache) {
      if (total <= MAX_CACHED_AUDIO_BYTES || this.bufferCache.size <= 1) break;
      // Never evict the song currently playing/anchored.
      if (buffer === this.currentBuffer) continue;
      this.bufferCache.delete(id);
      total -= audioBufferBytes(buffer);
    }
  }

  public async prepareSongBuffer(song: SongTrack): Promise<AudioBuffer> {
    const cached = this.getCachedBuffer(song.id);
    if (cached) return cached;

    const inflight = this.inFlightLoads.get(song.id);
    if (inflight) return inflight;

    const loadPromise = (async () => {
      const ctx = this.ensureContext();
      if (!song.isCustom && song.synthPreset) {
        const rendered = renderPresetAudioSync(ctx, song.synthPreset);
        this.cacheSongBuffer(song.id, rendered);
        return rendered;
      }

      const stored = await getCustomSongById(song.id);
      if (!stored) {
        throw new Error('Arquivo de áudio personalizado não encontrado no banco local.');
      }
      this.registerCustomBlob(song.id, stored.audioData);
      const decoded = await this.decodeAudioArrayBuffer(stored.audioData);
      this.cacheSongBuffer(song.id, decoded);
      return decoded;
    })();

    this.inFlightLoads.set(song.id, loadPromise);
    try {
      return await loadPromise;
    } finally {
      this.inFlightLoads.delete(song.id);
    }
  }

  public playInstantPreview(song: SongTrack, onEnded?: () => void): void {
    this.stopSong();
    const ctx = this.ensureContext();
    const startSec = song.previewStartSec ?? Math.min(12, song.durationSec * 0.22);

    let buf = this.getCachedBuffer(song.id);
    if (!buf && !song.isCustom && song.synthPreset) {
      buf = renderPresetAudioSync(ctx, song.synthPreset);
      this.cacheSongBuffer(song.id, buf);
    }

    if (buf) {
      this.currentBuffer = buf;
      this.onEndedCallback = onEnded || null;
      this.startBufferAt(startSec, true);
      this.previewStopTimer = window.setTimeout(() => {
        this.stopSong();
        onEnded?.();
      }, 15000);
      return;
    }

    const blobUrl = this.previewBlobUrls.get(song.id);
    if (blobUrl) {
      if (!this.htmlPreviewEl) {
        this.htmlPreviewEl = new Audio();
        this.htmlPreviewEl.preload = 'auto';
      }
      this.htmlPreviewEl.src = blobUrl;
      this.htmlPreviewEl.volume = Math.min(1, toPerceptualGain(this.musicVolume, 0.5) * 1.4);
      this.htmlPreviewEl.currentTime = startSec;
      this.htmlPreviewEl.onended = () => onEnded?.();
      this.htmlPreviewEl.play().catch(() => {});
      this.warmSongInBackground(song);

      this.previewStopTimer = window.setTimeout(() => {
        this.stopSong();
        onEnded?.();
      }, 15000);
      return;
    }

    this.playSong(song, startSec, onEnded).catch(() => onEnded?.());
  }

  /**
   * Starts a pre-cached buffer synchronously (zero async microtask delay after countdown hits 0).
   */
  public playCachedSongSync(
    song: SongTrack,
    fromSec = 0,
    onEnded?: () => void,
    rate = 1.0
  ): boolean {
    const cached = this.getCachedBuffer(song.id);
    if (!cached) return false;
    const ctx = this.ensureContext();
    if (ctx.state !== 'running') return false;
    this.stopSong();
    this.currentBuffer = cached;
    this.onEndedCallback = onEnded || null;
    this.playbackRate = rate;
    this.startBufferAt(fromSec, false, rate);
    return true;
  }

  public async playSong(
    song: SongTrack,
    fromSec = 0,
    onEnded?: () => void,
    rate = 1.0
  ): Promise<void> {
    const generation = ++this.playbackGeneration;
    this.playing = false;
    this.pauseOffsetSec = 0;
    this.onEndedCallback = null;
    this.stopSourceNodeOnly();

    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    if (generation !== this.playbackGeneration) return;

    const buffer = await this.prepareSongBuffer(song);
    // If stopSong()/pauseSong()/another playSong() happened while decoding, abort cleanly.
    if (generation !== this.playbackGeneration) return;

    this.currentBuffer = buffer;
    this.onEndedCallback = onEnded || null;
    this.playbackRate = rate;

    this.startBufferAt(fromSec, false, rate);
  }

  private startBufferAt(offsetSec: number, fadeIn = false, rate = 1.0): void {
    if (!this.ctx || !this.currentBuffer || !this.musicGain) return;
    this.stopSourceNodeOnly();

    const src = this.ctx.createBufferSource();
    src.buffer = this.currentBuffer;
    src.playbackRate.value = rate;

    if (fadeIn) {
      const fade = this.ctx.createGain();
      fade.gain.setValueAtTime(0.01, this.ctx.currentTime);
      fade.gain.linearRampToValueAtTime(1.0, this.ctx.currentTime + 0.08);
      src.connect(fade);
      fade.connect(this.musicGain);
    } else {
      src.connect(this.musicGain);
    }

    const safeOffset = Math.max(0, Math.min(offsetSec, this.currentBuffer.duration - 0.05));
    this.anchorCtxSec = this.ctx.currentTime;
    this.anchorSongSec = safeOffset;
    this.pauseOffsetSec = safeOffset;
    this.playbackRate = rate;
    this.playing = true;
    this.currentSource = src;

    src.onended = () => {
      if (this.playing && this.currentSource === src) {
        // stopSourceNodeOnly / pauseSong clear src.onended & currentSource, so arriving here
        // always means natural end-of-buffer (even when Bluetooth/driver latency > 0.25s).
        this.playing = false;
        this.currentSource = null;
        this.onEndedCallback?.();
      }
    };

    src.start(0, safeOffset);
  }

  public setPlaybackRate(rate: number): void {
    const safeRate = Math.max(0.5, Math.min(1.5, rate));
    if (this.playing && this.ctx) {
      const curSec = this.getCurrentTimeSec();
      this.playbackRate = safeRate;
      this.startBufferAt(curSec, false, safeRate);
    } else {
      this.playbackRate = safeRate;
    }
  }

  public seekToSec(sec: number): void {
    if (!this.currentBuffer) {
      this.pauseOffsetSec = Math.max(0, sec);
      return;
    }
    const clamped = Math.max(0, Math.min(sec, this.currentBuffer.duration - 0.06));
    if (this.playing) {
      this.startBufferAt(clamped, false, this.playbackRate);
    } else {
      this.pauseOffsetSec = clamped;
    }
  }

  private stopSourceNodeOnly(): void {
    if (this.previewStopTimer !== null) {
      clearTimeout(this.previewStopTimer);
      this.previewStopTimer = null;
    }
    if (this.htmlPreviewEl) {
      this.htmlPreviewEl.pause();
      this.htmlPreviewEl.onended = null;
    }
    if (this.currentSource) {
      try {
        this.currentSource.onended = null;
        this.currentSource.stop();
        this.currentSource.disconnect();
      } catch {
        // ignore
      }
      this.currentSource = null;
    }
  }

  public pauseSong(): void {
    this.playbackGeneration += 1;
    if (!this.playing || !this.ctx) return;
    this.pauseOffsetSec = this.getCurrentTimeSec();
    this.playing = false;
    this.stopSourceNodeOnly();
  }

  public resumeSong(): void {
    if (this.playing || !this.currentBuffer) return;
    this.ensureContext();
    this.startBufferAt(this.pauseOffsetSec, false, this.playbackRate);
  }

  public stopSong(): void {
    this.playbackGeneration += 1;
    this.playing = false;
    this.pauseOffsetSec = 0;
    this.playbackRate = 1.0;
    this.onEndedCallback = null;
    this.stopSourceNodeOnly();
  }

  public isPlaying(): boolean {
    return this.playing;
  }

  /**
   * Returns speaker-compensated song playback position in seconds!
   */
  public getCurrentTimeSec(): number {
    if (!this.ctx) return 0;
    if (!this.playing) return this.pauseOffsetSec;
    const hwLat = Math.min(
      0.25,
      (this.ctx.baseLatency || 0) +
        ((this.ctx as AudioContext & { outputLatency?: number }).outputLatency || 0)
    );
    return Math.max(
      0,
      this.anchorSongSec + (this.ctx.currentTime - this.anchorCtxSec - hwLat) * this.playbackRate
    );
  }

  public getCurrentTimeMs(): number {
    return this.getCurrentTimeSec() * 1000;
  }

  /**
   * How much the engine is already shifting the chart clock to compensate the device's output
   * latency. Surfaced in the pause menu so players can sanity-check their own sync offset.
   */
  public getLatencyCompensationMs(): number {
    if (!this.ctx) return 0;
    const hwLat = Math.min(
      0.25,
      (this.ctx.baseLatency || 0) +
        ((this.ctx as AudioContext & { outputLatency?: number }).outputLatency || 0)
    );
    return Math.round(hwLat * 1000);
  }

  public getDurationSec(): number {
    return this.currentBuffer?.duration || 0;
  }

  public getFrequencySpectrum(): Uint8Array {
    if (!this.analyser || !this.playing) {
      this.freqData.fill(0);
      return this.freqData;
    }
    this.analyser.getByteFrequencyData(this.freqData);
    return this.freqData;
  }

  // --- Clean UI & Tactile Non-Intrusive Gameplay SFX ---
  public playUiSelect(): void {
    const ctx = this.ensureContext();
    if (!this.sfxGain || !this.softTickBuf) return;
    const src = ctx.createBufferSource();
    src.buffer = this.softTickBuf;
    src.playbackRate.value = 1.25;
    src.connect(this.sfxGain);
    src.start();
  }

  public playUiConfirm(): void {
    const ctx = this.ensureContext();
    if (!this.sfxGain || !this.crispTapBuf) return;
    const src = ctx.createBufferSource();
    src.buffer = this.crispTapBuf;
    src.playbackRate.value = 1.15;
    src.connect(this.sfxGain);
    src.start();
  }

  public playHitSfx(judgment: Judgment, isSpecial = false): void {
    // 1. NEVER play ugly buzzer sounds on MISS, and respect 'off' mode for 100% pure music!
    if (judgment === 'MISS' || this.hitSoundMode === 'off') return;

    const ctx = this.ensureContext();
    if (!this.sfxGain) return;

    const buf = this.hitSoundMode === 'crisp' ? this.crispTapBuf : this.softTickBuf;
    if (!buf) return;

    const src = ctx.createBufferSource();
    src.buffer = buf;
    // Slight neutral percussive tightness variation without any tonal pitch clash
    src.playbackRate.value = isSpecial ? 1.18 : judgment === 'PERFECT' ? 1.0 : 0.9;

    const g = ctx.createGain();
    g.gain.value = judgment === 'PERFECT' ? 0.65 : 0.45;
    src.connect(g).connect(this.sfxGain);
    src.start();
  }

  public playGlassShatterAndTheurgy(): void {
    if (this.hitSoundMode === 'off') return;
    const ctx = this.ensureContext();
    if (!this.sfxGain || !this.shimmerBuf) return;
    // Pure unpitched air/glass shimmer — NEVER plays out-of-key synth chords over the song!
    const src = ctx.createBufferSource();
    src.buffer = this.shimmerBuf;
    const g = ctx.createGain();
    g.gain.value = 0.55;
    src.connect(g).connect(this.sfxGain);
    src.start();
  }

  public playMetronomeClick(accent: boolean): void {
    const ctx = this.ensureContext();
    if (!this.sfxGain || !this.crispTapBuf) return;
    const src = ctx.createBufferSource();
    src.buffer = this.crispTapBuf;
    src.playbackRate.value = accent ? 1.35 : 0.95;
    const g = ctx.createGain();
    g.gain.value = accent ? 1.0 : 0.7;
    src.connect(g).connect(this.sfxGain);
    src.start();
  }
}

export const audioEngine = new P3RAudioEngine();
