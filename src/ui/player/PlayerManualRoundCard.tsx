import type { RoundMode } from '../../engine/types';
import { formatModeOptions } from './PlayerLobby';

interface PlayerManualRoundCardProps {
  round: number;
  maxRounds: number;
  mode: RoundMode;
  phase: 'estimate' | 'bet';
  onChangeRound: (round: number) => void;
  onChangeMode: (mode: RoundMode) => void;
  onChangePhase: (phase: 'estimate' | 'bet') => void;
  onAdvanceRound: () => void;
}

export function PlayerManualRoundCard({
  round,
  maxRounds,
  mode,
  phase,
  onChangeRound,
  onChangeMode,
  onChangePhase,
  onAdvanceRound,
}: PlayerManualRoundCardProps) {
  return (
    <details className="card" open>
      <summary style={{ fontWeight: 700, fontSize: '0.96rem', color: 'var(--text)' }}>
        Round Control (QR-RPC / Skip Sync QR) — R{round}
      </summary>
      <div className="stack" style={{ marginTop: 8 }}>
        <p className="tiny">
          Set the round & mode announced by the Question Reader to submit directly without scanning
          a Host Sync QR.
        </p>
        <div className="row">
          <label className="field" style={{ flex: '0 0 90px' }}>
            Round
            <input
              type="number"
              min={1}
              max={maxRounds}
              value={round}
              onChange={(e) => onChangeRound(Math.max(1, Number(e.target.value) || 1))}
            />
          </label>
          <label className="field" style={{ flex: 1 }}>
            Mode
            <select value={mode} onChange={(e) => onChangeMode(e.target.value as RoundMode)}>
              {formatModeOptions().map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {mode === 'number_line' && (
          <div className="grid-2">
            <button
              type="button"
              className={phase === 'estimate' ? 'btn-primary' : ''}
              onClick={() => onChangePhase('estimate')}
            >
              1. Estimate
            </button>
            <button
              type="button"
              className={phase === 'bet' ? 'btn-primary' : ''}
              onClick={() => onChangePhase('bet')}
            >
              2. Bet Slot
            </button>
          </div>
        )}
        <button
          type="button"
          className="btn-sm"
          disabled={round >= maxRounds}
          onClick={onAdvanceRound}
        >
          {round >= maxRounds ? `Final Round (R${maxRounds})` : `Advance Local Round Counter (→ R${round + 1})`}
        </button>
      </div>
    </details>
  );
}
