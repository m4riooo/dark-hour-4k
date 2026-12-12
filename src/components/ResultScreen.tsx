import React from 'react';
import { RotateCcw, Home } from 'lucide-react';
import { PlayResult } from '../types';

interface ResultScreenProps {
  result: PlayResult;
  isNewRecord: boolean;
  onReplay: () => void;
  onMenu: () => void;
}

export const ResultScreen: React.FC<ResultScreenProps> = ({
  result,
  isNewRecord,
  onReplay,
  onMenu,
}) => {
  const timingTag =
    Math.abs(result.avgTimingOffsetMs) <= 10
      ? `TIMING: ${result.avgTimingOffsetMs >= 0 ? '+' : ''}${result.avgTimingOffsetMs}ms (CRAVADO)`
      : result.avgTimingOffsetMs < 0
      ? `TIMING MÉDIO: ${result.avgTimingOffsetMs}ms (EARLY)`
      : `TIMING MÉDIO: +${result.avgTimingOffsetMs}ms (LATE)`;

  return (
    <div className="result-screen single">
      <div className="result-left">
        <div className="p3r-tag">BATTLE REPORT // DARK HOUR CLEARED</div>
        <h1 className="result-song-title">{result.song.title}</h1>
        <div className="result-sub">
          TARTARUS 4K • {result.difficulty.toUpperCase()} • {timingTag}
          {result.noFailUsed && ' • SEM FALHA'}
        </div>

        <div className="result-score-box">
          <div className={`rank-emblem rank-${result.rank.replace('+', 'plus')}`}>{result.rank}</div>
          <div>
            <div className="score-label">
              TOTAL SCORE
              {isNewRecord && <span className="new-record">NOVO RECORDE!</span>}
              {result.fullCombo && <span className="fc-badge">FULL COMBO</span>}
              {result.noFailUsed && <span className="nf-badge">NO FAIL</span>}
            </div>
            <div className="score-big">{result.score.toLocaleString('pt-BR')}</div>
            <div className="acc-line">
              PRECISÃO: <strong>{result.accuracy}%</strong> • MAX COMBO:{' '}
              <strong>{result.maxCombo}x</strong> • THEURGY: <strong>{result.theurgiesTriggered}x</strong>
            </div>
            {!!result.holdBreaks && (
              <div className="hold-break-line">
                HOLD BREAK <strong>{result.holdBreaks}×</strong> • COMBO ZERADO
              </div>
            )}
          </div>
        </div>

        <div className="judge-breakdown">
          <div className="jb-item c-perf">
            <span>PERFECT</span>
            <strong>{result.counts.PERFECT}</strong>
          </div>
          <div className="jb-item c-great">
            <span>GREAT</span>
            <strong>{result.counts.GREAT}</strong>
          </div>
          <div className="jb-item c-good">
            <span>GOOD</span>
            <strong>{result.counts.GOOD}</strong>
          </div>
          <div className="jb-item c-miss">
            <span>MISS</span>
            <strong>{result.counts.MISS}</strong>
          </div>
        </div>

        <div className="result-actions">
          <button className="p3r-btn primary" onClick={onReplay}>
            <RotateCcw size={17} /> JOGAR NOVAMENTE
          </button>
          <button className="p3r-btn" onClick={onMenu}>
            <Home size={17} /> SELEÇÃO DE MÚSICAS
          </button>
        </div>
      </div>
    </div>
  );
};
