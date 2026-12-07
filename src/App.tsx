import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Upload,
  Download,
  Sliders,
  Edit3,
  Smartphone,
  Trash2,
  Volume2,
  VolumeX,
  RotateCw,
  RefreshCw,
  Package,
  X,
} from 'lucide-react';
import {
  BeatNote,
  Difficulty,
  HitSoundMode,
  PlayResult,
  RankGrade,
  SongBestRecord,
  SongTrack,
  UserSettings,
} from './types';
import { getBuiltinSongs } from './audio/synthGenerator';
import {
  deleteCustomSongFromDb,
  getCustomSongById,
  loadAllCustomSongsFull,
  saveCustomSongToDb,
  updateCustomSongTrack,
} from './audio/customSongStore';
import { analyzeAudioAndGenerateCharts, CURRENT_CHART_VERSION } from './audio/beatDetector';
import { audioEngine } from './audio/audioEngine';
import { RhythmStage } from './components/RhythmStage';
import { ResultScreen } from './components/ResultScreen';
import { BeatmapEditor } from './components/BeatmapEditor';
import { CalibrationModal } from './components/CalibrationModal';
import { DEFAULT_KEYBINDS, formatKeyLabel } from './utils/keybinds';
import { isDh4kBuffer, packSongPackage, unpackSongPackage } from './utils/dh4kPackage';

type ScreenState = 'hub' | 'play' | 'result' | 'editor';

const SETTINGS_KEY = 'p3r_beat_settings_v1';
const HIGHSCORES_KEY = 'p3r_beat_highscores_v1';
const BUILTIN_OVERRIDES_KEY = 'p3r_beat_builtin_charts_v1';

const DEFAULT_SETTINGS: UserSettings = {
  audioOffsetMs: 0,
  noteSpeed: 1.1,
  musicVolume: 0.5,
  sfxVolume: 0.6,
  hitSoundMode: 'soft',
  showTouchHints: true,
  noFail: false,
  keybinds: DEFAULT_KEYBINDS,
};

// Keeps the old key format so records saved before this update still count
const scoreKeyFor = (songId: string, diff: Difficulty) => `${songId}__highway__${diff}`;
const RANK_ORDER: Record<RankGrade, number> = { 'S+': 5, S: 4, A: 3, B: 2, C: 1 };

function normalizeRecordMap(rawMap: Record<string, unknown>): Record<string, SongBestRecord> {
  const out: Record<string, SongBestRecord> = {};
  for (const [k, val] of Object.entries(rawMap || {})) {
    if (typeof val === 'number') {
      out[k] = { score: val };
    } else if (val && typeof val === 'object' && 'score' in val) {
      out[k] = val as SongBestRecord;
    }
  }
  return out;
}

export const App: React.FC = () => {
  const [screen, setScreen] = useState<ScreenState>('hub');
  const [songs, setSongs] = useState<SongTrack[]>(() => {
    const builtins = getBuiltinSongs();
    try {
      const savedOverrides = JSON.parse(localStorage.getItem(BUILTIN_OVERRIDES_KEY) || '{}');
      return builtins.map((s) => (savedOverrides[s.id] ? { ...s, charts: savedOverrides[s.id] } : s));
    } catch {
      return builtins;
    }
  });

  const [selectedSongId, setSelectedSongId] = useState<string>('builtin-ambush');
  const [difficulty, setDifficulty] = useState<Difficulty>('normal');
  const [settings, setSettings] = useState<UserSettings>(() => {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : DEFAULT_SETTINGS;
    } catch {
      return DEFAULT_SETTINGS;
    }
  });

  const [records, setRecords] = useState<Record<string, SongBestRecord>>(() => {
    try {
      return normalizeRecordMap(JSON.parse(localStorage.getItem(HIGHSCORES_KEY) || '{}'));
    } catch {
      return {};
    }
  });

  const [lastResult, setLastResult] = useState<PlayResult | null>(null);
  const [lastWasRecord, setLastWasRecord] = useState(false);
  const [showCalibration, setShowCalibration] = useState(false);
  const [showIphoneGuide, setShowIphoneGuide] = useState(false);
  const [importingStatus, setImportingStatus] = useState<string | null>(null);
  const [isPortraitMobile, setIsPortraitMobile] = useState(false);
  const [dismissPortraitWarn, setDismissPortraitWarn] = useState(false);
  const [previewPlayingId, setPreviewPlayingId] = useState<string | null>(null);

  const mp3InputRef = useRef<HTMLInputElement | null>(null);
  const dh4kInputRef = useRef<HTMLInputElement | null>(null);

  // Wake audio hardware on first interaction so previews start instantly
  useEffect(() => {
    const wakeAudio = () => {
      audioEngine.unlockOnUserGesture();
      getBuiltinSongs().forEach((b) => audioEngine.warmSongInBackground(b));
    };
    window.addEventListener('pointerdown', wakeAudio, { once: true });
    window.addEventListener('keydown', wakeAudio, { once: true });
    return () => {
      window.removeEventListener('pointerdown', wakeAudio);
      window.removeEventListener('keydown', wakeAudio);
    };
  }, []);

  // Load custom MP3s and upgrade outdated beatmaps
  useEffect(() => {
    let cancelled = false;
    loadAllCustomSongsFull().then(async (storedList) => {
      if (cancelled || storedList.length === 0) return;

      for (const item of storedList) {
        audioEngine.registerCustomBlob(item.track.id, item.audioData);
      }
      setSongs((prev) => [...prev.filter((p) => !p.isCustom), ...storedList.map((s) => s.track)]);

      const outdated = storedList.filter((s) => s.track.chartVersion !== CURRENT_CHART_VERSION);
      if (outdated.length === 0) return;

      setImportingStatus(`Atualizando ${outdated.length} música(s) para o Auto-Beatmap v${CURRENT_CHART_VERSION}...`);
      for (const item of outdated) {
        try {
          const decoded = await audioEngine.decodeAudioArrayBuffer(item.audioData);
          audioEngine.cacheBuffer(item.track.id, decoded);
          const analyzed = analyzeAudioAndGenerateCharts(decoded, item.track.id);
          const upgraded: SongTrack = {
            ...item.track,
            bpm: analyzed.bpm,
            previewStartSec: analyzed.previewStartSec,
            chartVersion: CURRENT_CHART_VERSION,
            charts: analyzed.charts,
          };
          await saveCustomSongToDb(upgraded, item.audioData);
          if (!cancelled) setSongs((prev) => prev.map((s) => (s.id === upgraded.id ? upgraded : s)));
        } catch (e) {
          console.error('Falha ao atualizar beatmap antigo:', e);
        }
      }
      if (!cancelled) setImportingStatus(null);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    audioEngine.setAudioPreferences(settings.musicVolume, settings.sfxVolume, settings.hitSoundMode);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }, [settings]);

  useEffect(() => {
    const checkOrientation = () => {
      setIsPortraitMobile(window.innerHeight > window.innerWidth && window.innerWidth < 650);
    };
    checkOrientation();
    window.addEventListener('resize', checkOrientation);
    return () => window.removeEventListener('resize', checkOrientation);
  }, []);

  const selectedSong = songs.find((s) => s.id === selectedSongId) || songs[0];
  const selectedRec = records[scoreKeyFor(selectedSong.id, difficulty)];
  const bestScore = selectedRec?.score || 0;

  useEffect(() => {
    if (selectedSong) audioEngine.warmSongInBackground(selectedSong);
  }, [selectedSong]);

  const cycleHitSoundMode = () => {
    const order: HitSoundMode[] = ['soft', 'off', 'crisp'];
    const nextMode = order[(order.indexOf(settings.hitSoundMode) + 1) % order.length];
    const next = { ...settings, hitSoundMode: nextMode };
    audioEngine.setAudioPreferences(next.musicVolume, next.sfxVolume, nextMode);
    setSettings(next);
    if (nextMode !== 'off') audioEngine.playHitSfx('PERFECT');
  };

  const handleTogglePreview = (song: SongTrack) => {
    audioEngine.unlockOnUserGesture();
    if (previewPlayingId === song.id) {
      audioEngine.stopSong();
      setPreviewPlayingId(null);
      return;
    }
    setPreviewPlayingId(song.id);
    audioEngine.playInstantPreview(song, () => {
      setPreviewPlayingId((curr) => (curr === song.id ? null : curr));
    });
  };

  const handleReanalyzeSong = async (song: SongTrack, ev: React.MouseEvent) => {
    ev.stopPropagation();
    audioEngine.stopSong();
    setPreviewPlayingId(null);
    setImportingStatus(`Regerando Auto-Beatmap de "${song.title}"...`);
    try {
      const decoded = await audioEngine.prepareSongBuffer(song);
      const analyzed = analyzeAudioAndGenerateCharts(decoded, song.id);
      const updated: SongTrack = {
        ...song,
        bpm: analyzed.bpm,
        previewStartSec: analyzed.previewStartSec,
        chartVersion: CURRENT_CHART_VERSION,
        charts: analyzed.charts,
      };
      setSongs((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      if (updated.isCustom) await updateCustomSongTrack(updated);
      audioEngine.playUiConfirm();
    } finally {
      setImportingStatus(null);
    }
  };

  const importDh4kArrayBuffer = async (arrayBuf: ArrayBuffer, fileName: string) => {
    setImportingStatus(`Importando pacote "${fileName}"...`);
    const { track, audioData } = unpackSongPackage(arrayBuf);

    if (track.isCustom) {
      if (!audioData || audioData.byteLength === 0) {
        throw new Error('Pacote sem arquivo de áudio.');
      }
      audioEngine.registerCustomBlob(track.id, audioData);
      const decoded = await audioEngine.decodeAudioArrayBuffer(audioData);
      audioEngine.cacheBuffer(track.id, decoded);
      await saveCustomSongToDb(track, audioData);

      setSongs((prev) => {
        const exists = prev.some((s) => s.id === track.id);
        return exists ? prev.map((s) => (s.id === track.id ? track : s)) : [...prev, track];
      });
      setSelectedSongId(track.id);
    } else {
      setSongs((prev) =>
        prev.map((s) => (s.id === track.id ? { ...s, charts: track.charts } : s))
      );
      try {
        const current = JSON.parse(localStorage.getItem(BUILTIN_OVERRIDES_KEY) || '{}');
        current[track.id] = track.charts;
        localStorage.setItem(BUILTIN_OVERRIDES_KEY, JSON.stringify(current));
      } catch {
        // ignore
      }
      setSelectedSongId(track.id);
    }

    audioEngine.playUiConfirm();
    setImportingStatus(`Pacote "${track.title}" importado com sucesso!`);
    setTimeout(() => setImportingStatus(null), 2600);
  };

  const handleImportPackageFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';

    audioEngine.unlockOnUserGesture();
    audioEngine.stopSong();
    setPreviewPlayingId(null);

    try {
      const arrayBuf = await file.arrayBuffer();
      await importDh4kArrayBuffer(arrayBuf, file.name);
    } catch (err) {
      console.error(err);
      setImportingStatus('Arquivo inválido. Selecione um pacote .dh4k exportado do jogo.');
      setTimeout(() => setImportingStatus(null), 3500);
    }
  };

  const handleExportSongPackage = async (song: SongTrack) => {
    setImportingStatus(`Empacotando "${song.title}" (.dh4k)...`);
    try {
      let audioData: ArrayBuffer | null = null;
      if (song.isCustom) {
        const stored = await getCustomSongById(song.id);
        if (!stored) throw new Error('Áudio não encontrado.');
        audioData = stored.audioData;
      }

      const blob = packSongPackage(song, audioData);
      const safeName =
        song.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'musica';
      const fileName = `${safeName}.dh4k`;

      const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent);
      if (isIos && typeof navigator.share === 'function') {
        const fileObj = new File([blob], fileName, { type: 'application/octet-stream' });
        if (navigator.canShare?.({ files: [fileObj] })) {
          await navigator.share({
            files: [fileObj],
            title: `${song.title} (.dh4k)`,
          });
          setImportingStatus(null);
          return;
        }
      }

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      audioEngine.playUiConfirm();
      setImportingStatus(`Pacote "${fileName}" baixado! Envie para seu iPhone ou PC.`);
      setTimeout(() => setImportingStatus(null), 3200);
    } catch (err) {
      console.error(err);
      setImportingStatus('Não foi possível exportar o pacote .dh4k.');
      setTimeout(() => setImportingStatus(null), 3000);
    }
  };

  const handleImportAudioFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';

    audioEngine.unlockOnUserGesture();
    audioEngine.stopSong();
    setPreviewPlayingId(null);
    setImportingStatus(`Rastreando batidas e BPM de "${file.name}"...`);

    try {
      const arrayBuf = await file.arrayBuffer();
      if (isDh4kBuffer(arrayBuf) || file.name.toLowerCase().endsWith('.dh4k')) {
        await importDh4kArrayBuffer(arrayBuf, file.name);
        return;
      }

      const id = `custom-${Date.now()}`;
      audioEngine.registerCustomBlob(id, arrayBuf);

      const decoded = await audioEngine.decodeAudioArrayBuffer(arrayBuf);
      const analyzed = analyzeAudioAndGenerateCharts(decoded, id);
      const newTrack: SongTrack = {
        id,
        title: file.name.replace(/\.[^/.]+$/, '').toUpperCase().slice(0, 34),
        subtitle: 'CUSTOM TRACK // AUTO-BEATMAP',
        artist: 'MP3 Importado',
        bpm: analyzed.bpm,
        durationSec: Math.round(decoded.duration),
        previewStartSec: analyzed.previewStartSec,
        chartVersion: CURRENT_CHART_VERSION,
        isCustom: true,
        accentColor: '#84ff9f',
        secondaryColor: '#00e5ff',
        charts: analyzed.charts,
      };

      audioEngine.cacheBuffer(id, decoded);
      await saveCustomSongToDb(newTrack, arrayBuf);
      setSongs((prev) => [...prev, newTrack]);
      setSelectedSongId(id);
      audioEngine.playUiConfirm();
      setImportingStatus(null);
    } catch (err) {
      console.error(err);
      setImportingStatus('Erro ao decodificar arquivo de áudio. Tente MP3, WAV ou M4A.');
      setTimeout(() => setImportingStatus(null), 3500);
    }
  };

  const handleDeleteCustomSong = async (songId: string, ev: React.MouseEvent) => {
    ev.stopPropagation();
    audioEngine.stopSong();
    audioEngine.revokeCustomBlob(songId);
    await deleteCustomSongFromDb(songId);
    setSongs((prev) => {
      const next = prev.filter((s) => s.id !== songId);
      if (selectedSongId === songId && next.length > 0) setSelectedSongId(next[0].id);
      return next;
    });
  };

  const handleStartBattle = async () => {
    audioEngine.unlockOnUserGesture();
    audioEngine.stopSong();
    setPreviewPlayingId(null);

    if (selectedSong.isCustom && selectedSong.chartVersion !== CURRENT_CHART_VERSION) {
      setImportingStatus(`Sincronizando "${selectedSong.title}" para Auto-Beatmap v${CURRENT_CHART_VERSION}...`);
      try {
        const decoded = await audioEngine.prepareSongBuffer(selectedSong);
        const analyzed = analyzeAudioAndGenerateCharts(decoded, selectedSong.id);
        const upgraded: SongTrack = {
          ...selectedSong,
          bpm: analyzed.bpm,
          previewStartSec: analyzed.previewStartSec,
          chartVersion: CURRENT_CHART_VERSION,
          charts: analyzed.charts,
        };
        setSongs((prev) => prev.map((s) => (s.id === upgraded.id ? upgraded : s)));
        await updateCustomSongTrack(upgraded);
      } catch (err) {
        console.error('Falha ao atualizar beatmap antes da partida:', err);
      } finally {
        setImportingStatus(null);
      }
    }

    audioEngine.playUiConfirm();
    setScreen('play');
  };

  const handleFinishStage = (result: PlayResult) => {
    const key = scoreKeyFor(result.song.id, result.difficulty);
    const prevRec = records[key];
    const previousScore = prevRec?.score || 0;
    setLastWasRecord(result.score > previousScore);
    setLastResult(result);

    setRecords((prev) => {
      const old = prev[key];
      const bestRank =
        !old?.rank || RANK_ORDER[result.rank] > RANK_ORDER[old.rank] ? result.rank : old.rank;
      const updatedRec: SongBestRecord = {
        score: Math.max(old?.score || 0, result.score),
        rank: bestRank,
        accuracy: Math.max(old?.accuracy || 0, result.accuracy),
        maxCombo: Math.max(old?.maxCombo || 0, result.maxCombo),
        fullCombo: Boolean(old?.fullCombo || result.fullCombo),
      };
      const next = { ...prev, [key]: updatedRec };
      localStorage.setItem(HIGHSCORES_KEY, JSON.stringify(next));
      return next;
    });
    setScreen('result');
  };

  const handleSaveEditedChart = async (diff: Difficulty, updatedNotes: BeatNote[]) => {
    const updatedSong: SongTrack = {
      ...selectedSong,
      charts: { ...selectedSong.charts, [diff]: updatedNotes },
    };
    setSongs((prev) => prev.map((s) => (s.id === updatedSong.id ? updatedSong : s)));

    if (updatedSong.isCustom) {
      await updateCustomSongTrack(updatedSong);
    } else {
      try {
        const current = JSON.parse(localStorage.getItem(BUILTIN_OVERRIDES_KEY) || '{}');
        current[updatedSong.id] = updatedSong.charts;
        localStorage.setItem(BUILTIN_OVERRIDES_KEY, JSON.stringify(current));
      } catch {
        // ignore
      }
    }
  };

  return (
    <div className="app-shell">
      {isPortraitMobile && !dismissPortraitWarn && (
        <div className="portrait-guard-overlay">
          <RotateCw size={44} color="#00e5ff" className="spin-slow" />
          <div className="p3r-tag">MODO CONSOLE PORTÁTIL</div>
          <h2>GIRE SEU IPHONE PARA A HORIZONTAL</h2>
          <p>O jogo foi desenhado em paisagem para você jogar com os dois polegares!</p>
          <button className="p3r-btn small" onClick={() => setDismissPortraitWarn(true)}>
            CONTINUAR ASSIM MESMO
          </button>
        </div>
      )}

      {screen === 'hub' && (
        <div className="hub-container">
          <div className="p3r-bg-slash" />
          <div className="p3r-bg-moon" />

          <header className="hub-topbar">
            <div className="brand-block">
              <span className="brand-badge">MIDNIGHT // TARTARUS 4K • AUTO v{CURRENT_CHART_VERSION}</span>
              <h1 className="brand-title">
                DARK HOUR <span>4K BEAT</span>
              </h1>
            </div>

            <div className="topbar-actions">
              <button className="p3r-btn small" onClick={() => mp3InputRef.current?.click()}>
                <Upload size={15} /> IMPORTAR MP3
              </button>
              <input
                ref={mp3InputRef}
                type="file"
                accept="audio/*,.mp3,.wav,.m4a,.ogg"
                style={{ display: 'none' }}
                onChange={handleImportAudioFile}
              />

              <button
                className="p3r-btn small"
                title="Importar pacote .dh4k (música + beatmaps prontos)"
                onClick={() => dh4kInputRef.current?.click()}
              >
                <Package size={15} /> .DH4K
              </button>
              <input
                ref={dh4kInputRef}
                type="file"
                style={{ display: 'none' }}
                onChange={handleImportPackageFile}
              />

              <button
                className="p3r-btn small"
                onClick={() => {
                  audioEngine.stopSong();
                  setPreviewPlayingId(null);
                  setScreen('editor');
                }}
              >
                <Edit3 size={15} /> EDITOR
              </button>

              <button
                className="p3r-btn small"
                title="Alternar ou desligar som das teclas"
                onClick={cycleHitSoundMode}
              >
                {settings.hitSoundMode === 'off' ? <VolumeX size={15} /> : <Volume2 size={15} />}
                TECLA:{' '}
                {settings.hitSoundMode === 'off' ? 'MUDO' : settings.hitSoundMode === 'soft' ? 'SUAVE' : 'TAMBORIM'}
              </button>

              <button className="p3r-btn small" onClick={() => setShowCalibration(true)}>
                <Sliders size={15} /> AJUSTES
              </button>

              <button className="p3r-btn small accent-outline" onClick={() => setShowIphoneGuide(true)}>
                <Smartphone size={15} /> IPHONE
              </button>
            </div>
          </header>

          {importingStatus && <div className="import-toast">{importingStatus}</div>}

          <main className="hub-main">
            <section className="song-list-panel">
              <div className="section-label">SELECT TRACK // TARTARUS JUKEBOX</div>
              <div className="song-scroll">
                {songs.map((song) => {
                  const active = song.id === selectedSong.id;
                  const songRec = records[scoreKeyFor(song.id, difficulty)];
                  return (
                    <div
                      key={song.id}
                      className={`song-card ${active ? 'selected' : ''}`}
                      onClick={() => {
                        audioEngine.playUiSelect();
                        setSelectedSongId(song.id);
                      }}
                    >
                      <div className="song-card-bar" style={{ background: song.accentColor }} />
                      <div className="song-card-info">
                        <div className="song-card-title-row">
                          <strong>{song.title}</strong>
                          {song.isCustom && <span className="custom-chip">MP3</span>}
                          {songRec?.rank && (
                            <span className={`list-rank-pill rank-${songRec.rank.replace('+', 'plus')}`}>
                              {songRec.rank}
                            </span>
                          )}
                          {songRec?.fullCombo && <span className="list-fc-pill">FC</span>}
                        </div>
                        <span className="song-card-sub">
                          {song.bpm} BPM • {song.durationSec}s • {song.charts[difficulty]?.length || 0} notas
                          {songRec?.accuracy !== undefined && ` • ${songRec.accuracy}%`}
                        </span>
                      </div>

                      <div className="song-card-btns">
                        <button
                          className={`mini-icon-btn ${previewPlayingId === song.id ? 'playing' : ''}`}
                          title="Ouvir prévia"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            handleTogglePreview(song);
                          }}
                        >
                          <Volume2 size={15} />
                        </button>
                        {song.isCustom && (
                          <>
                            <button
                              className="mini-icon-btn"
                              title="Regerar Auto-Beatmap"
                              onClick={(ev) => handleReanalyzeSong(song, ev)}
                            >
                              <RefreshCw size={14} />
                            </button>
                            <button
                              className="mini-icon-btn del"
                              title="Remover música"
                              onClick={(ev) => handleDeleteCustomSong(song.id, ev)}
                            >
                              <Trash2 size={14} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            <section className="stage-config-panel">
              <div className="config-card">
                <div className="section-label">DIFICULDADE</div>
                <div className="diff-row">
                  {(['normal', 'hard', 'merciless'] as Difficulty[]).map((d) => (
                    <button
                      key={d}
                      className={`diff-tab diff-${d} ${difficulty === d ? 'active' : ''}`}
                      onClick={() => {
                        audioEngine.playUiSelect();
                        setDifficulty(d);
                      }}
                    >
                      <span>{d.toUpperCase()}</span>
                      <small>{selectedSong.charts[d]?.length || 0} HIT</small>
                    </button>
                  ))}
                </div>
              </div>

              <div className="config-card track-card">
                <div className="track-header-row">
                  <span className="section-label">FAIXA SELECIONADA</span>
                  <span className="best-score-tag">
                    {selectedRec?.rank ? `[${selectedRec.rank}] ` : ''}
                    RECORDE: {bestScore.toLocaleString('pt-BR')}
                    {selectedRec?.accuracy !== undefined ? ` • ${selectedRec.accuracy}%` : ''}
                    {selectedRec?.maxCombo ? ` • ${selectedRec.maxCombo}x` : ''}
                  </span>
                </div>
                <div className="track-info">
                  <strong style={{ color: selectedSong.accentColor }}>{selectedSong.title}</strong>
                  <span>{selectedSong.subtitle}</span>
                </div>
                <div className="track-footer">
                  <p className="controls-hint">
                    PC: {settings.keybinds.map(formatKeyLabel).join(' · ')} &nbsp;|&nbsp; iPhone: pads 1 · 2 · 3 · 4
                    <br />
                    <span className="chip-row">
                      <button
                        type="button"
                        className={`hp-mode-chip ${settings.noFail ? 'nofail' : 'real'}`}
                        onClick={() =>
                          setSettings((prev) => ({ ...prev, noFail: !prev.noFail }))
                        }
                      >
                        {settings.noFail ? 'MODO: SEM FALHA (TREINO)' : 'MODO: HP REAL (GAME OVER)'}
                      </button>
                      <button
                        type="button"
                        className="hp-mode-chip"
                        title="Exportar música + beatmaps em 1 arquivo .dh4k para transferir para o iPhone ou PC"
                        onClick={() => handleExportSongPackage(selectedSong)}
                      >
                        <Download size={12} /> EXPORTAR .DH4K
                      </button>
                    </span>
                  </p>
                  <button className="raid-launch-btn" onClick={handleStartBattle}>
                    <Play size={22} fill="currentColor" />
                    <span>INICIAR</span>
                  </button>
                </div>
              </div>
            </section>
          </main>
        </div>
      )}

      {screen === 'play' && (
        <RhythmStage
          song={selectedSong}
          difficulty={difficulty}
          settings={settings}
          onFinish={handleFinishStage}
          onUpdateSettings={setSettings}
          onToggleHitSound={cycleHitSoundMode}
          onExit={() => setScreen('hub')}
        />
      )}

      {screen === 'result' && lastResult && (
        <ResultScreen
          result={lastResult}
          isNewRecord={lastWasRecord}
          onReplay={() => setScreen('play')}
          onMenu={() => setScreen('hub')}
        />
      )}

      {screen === 'editor' && (
        <BeatmapEditor
          song={selectedSong}
          difficulty={difficulty}
          keybinds={settings.keybinds}
          onSaveChart={handleSaveEditedChart}
          onBack={() => setScreen('hub')}
        />
      )}

      {showCalibration && (
        <CalibrationModal settings={settings} onChange={setSettings} onClose={() => setShowCalibration(false)} />
      )}

      {showIphoneGuide && (
        <div className="stage-overlay">
          <div className="p3r-modal-card">
            <div className="modal-top-row">
              <div>
                <div className="p3r-tag">MOBILE PORTABLE SETUP</div>
                <h2>COMO JOGAR EM TELA CHEIA NO IPHONE</h2>
              </div>
              <button className="icon-close-btn" onClick={() => setShowIphoneGuide(false)}>
                <X size={20} />
              </button>
            </div>
            <ol className="iphone-steps">
              <li>
                Abra o link publicado do jogo direto no <strong>Safari</strong> do iPhone (funciona no Wi-Fi ou 4G/5G).
              </li>
              <li>
                Toque no botão <strong>Compartilhar</strong> e escolha <strong>"Adicionar à Tela de Início"</strong>.
              </li>
              <li>
                Abra o ícone <strong>Dark Hour 4K</strong> e gire na <strong>horizontal</strong> para jogar em tela cheia (e até offline com seus MP3s salvos!).
              </li>
            </ol>
            <div className="modal-footer-right">
              <button className="p3r-btn primary" onClick={() => setShowIphoneGuide(false)}>
                ENTENDIDO!
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
