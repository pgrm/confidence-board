import { useEffect, useState } from 'react';
import { parseSmartNumber } from '../engine/numberParser';
import {
  MODE_CHOICES,
  ROUND_MODE_LABELS,
  type NumberLineState,
  type RoundMode,
} from '../engine/types';
import { Scratchpad } from './Scratchpad';

interface PlayerEstimateTrayProps {
  playerName: string;
  initialRaw?: string;
  onSubmit: (value: number, display: string) => void;
}

export function PlayerEstimateTray({
  playerName,
  initialRaw = '',
  onSubmit,
}: PlayerEstimateTrayProps) {
  const [raw, setRaw] = useState(initialRaw);
  const parsed = parseSmartNumber(raw);

  useEffect(() => {
    setRaw(initialRaw);
  }, [initialRaw]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!parsed) return;
    onSubmit(parsed.value, parsed.display);
  };

  return (
    <form onSubmit={handleSubmit} className="stack">
      <div className="row-between">
        <h3>Number Line Estimate</h3>
        <span className="pill">{playerName}</span>
      </div>
      <label className="field">
        Your numeric estimate (supports 1.5k, 3M, 1e9, negatives, 71%)
        <input
          type="text"
          inputMode="text"
          placeholder="e.g. 384,400 or 1.5k or 3e8"
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          autoComplete="off"
        />
      </label>
      <div className="row-between">
        {parsed ? (
          <span className="pill pill-success">
            Parsed: {parsed.display} ({parsed.value})
          </span>
        ) : (
          <span className="tiny">
            {raw.trim() ? 'Enter a valid number' : 'Type your best estimate'}
          </span>
        )}
      </div>
      <Scratchpad />
      <button type="submit" className="btn-primary btn-block" disabled={!parsed}>
        Lock In Estimate
      </button>
    </form>
  );
}

interface PlayerBetTrayProps {
  playerName: string;
  mode: RoundMode;
  tokenValues: number[];
  usedTokens: number[];
  numberLine: NumberLineState | null;
  playerCount?: number;
  initialChoice?: string;
  initialToken?: number | null;
  onSubmit: (choice: string, token: number) => void;
}

export function PlayerBetTray({
  playerName,
  mode,
  tokenValues,
  usedTokens,
  numberLine,
  playerCount = 4,
  initialChoice = '',
  initialToken = null,
  onSubmit,
}: PlayerBetTrayProps) {
  const [choice, setChoice] = useState(initialChoice);
  const [token, setToken] = useState<number | null>(initialToken);
  const usedSet = new Set(usedTokens);

  useEffect(() => {
    setChoice(initialChoice);
    setToken(initialToken);
  }, [initialChoice, initialToken, mode]);

  const fallbackSlots = Array.from({ length: Math.max(2, playerCount + 1) }, (_, i) => ({
    id: `S${i}`,
    label: i === 0 ? 'Slot S0 (< lowest)' : i === playerCount ? `Slot S${i} (> highest)` : `Slot S${i}`,
  }));

  const handleConfirm = () => {
    if (!choice || token === null || usedSet.has(token)) return;
    onSubmit(choice, token);
  };

  return (
    <div className="stack">
      <div className="row-between">
        <h3>{ROUND_MODE_LABELS[mode]}</h3>
        <span className="pill">{playerName}</span>
      </div>

      {mode === 'number_line' ? (
        <div className="number-line">
          <span className="tiny">
            {numberLine
              ? 'Pick the interval where the true answer lands:'
              : 'Skipped Host sync QR? Pick the slot ID shown on the Host table display:'}
          </span>
          {numberLine
            ? numberLine.slots.map((slot) => (
                <button
                  key={slot.id}
                  type="button"
                  className={`nl-slot ${choice === slot.id ? 'selected' : ''}`}
                  onClick={() => setChoice(slot.id)}
                >
                  <span>{slot.label}</span>
                  <span className="tiny">{slot.id}</span>
                </button>
              ))
            : fallbackSlots.map((slot) => (
                <button
                  key={slot.id}
                  type="button"
                  className={`nl-slot ${choice === slot.id ? 'selected' : ''}`}
                  onClick={() => setChoice(slot.id)}
                >
                  <span>{slot.label}</span>
                </button>
              ))}
        </div>
      ) : (
        <div className={mode === 'multiple_choice' ? 'grid-4' : 'grid-2'}>
          {MODE_CHOICES[mode].map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={`choice-btn ${choice === opt.value ? 'selected' : ''}`}
              onClick={() => setChoice(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}

      <div className="stack">
        <div className="row-between">
          <span className="tiny" style={{ fontWeight: 700 }}>
            Confidence Token (single-use)
          </span>
          <span className="tiny">
            {tokenValues.length - usedTokens.length} left
          </span>
        </div>
        <div className="token-grid">
          {tokenValues.map((val) => {
            const isUsed = usedSet.has(val);
            const isSelected = token === val;
            return (
              <button
                key={val}
                type="button"
                className={`token-chip ${isUsed ? 'used' : ''} ${isSelected ? 'selected' : ''}`}
                disabled={isUsed}
                onClick={() => setToken(val)}
                aria-label={`Token ${val}${isUsed ? ' (used)' : ''}`}
              >
                {val}
              </button>
            );
          })}
        </div>
      </div>

      <button
        type="button"
        className="btn-primary btn-block"
        disabled={!choice || token === null || usedSet.has(token)}
        onClick={handleConfirm}
      >
        Lock In Bet {token !== null ? `(${token})` : ''}
      </button>
    </div>
  );
}
