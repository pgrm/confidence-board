import { useEffect, useState } from 'react';
import { formatChoiceLabel } from '../engine/helpers';
import { parseSmartNumber } from '../engine/numberParser';
import {
  ROUND_MODE_LABELS,
  type NumberLineState,
  type RoundMode,
} from '../engine/types';
import { Scratchpad } from './Scratchpad';
import { ModeChoiceGrid } from './shared/ModeChoiceGrid';

interface PlayerEstimateTrayProps {
  playerName: string;
  initialRaw?: string;
  isLocked?: boolean;
  autoHideOnLock?: boolean;
  onSubmit: (value: number, display: string) => void;
}

export function PlayerEstimateTray({
  playerName,
  initialRaw = '',
  isLocked = false,
  autoHideOnLock = true,
  onSubmit,
}: PlayerEstimateTrayProps) {
  const [raw, setRaw] = useState(initialRaw);
  const [hidden, setHidden] = useState<boolean>(Boolean(isLocked && autoHideOnLock));
  const parsed = parseSmartNumber(raw);

  useEffect(() => {
    setRaw(initialRaw);
  }, [initialRaw]);

  useEffect(() => {
    if (!isLocked) setHidden(false);
  }, [isLocked]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!parsed) return;
    onSubmit(parsed.value, parsed.display);
    if (autoHideOnLock) setHidden(true);
  };

  if (hidden && parsed) {
    return (
      <div className="stack">
        <div className="row-between">
          <h3>Number Line Estimate</h3>
          <span className="pill">{playerName}</span>
        </div>
        <div className="card-subtle stack" style={{ textAlign: 'center', alignItems: 'center' }}>
          <span className="pill pill-success">✓ Estimate Locked In</span>
          <p className="muted">Your number: <strong>🔒 Hidden</strong></p>
        </div>
        <button type="button" className="btn-block" onClick={() => setHidden(false)}>
          👁 Show / Change Estimate
        </button>
      </div>
    );
  }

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
      {isLocked && autoHideOnLock && (
        <button
          type="button"
          className="btn-sm btn-block"
          onClick={() => {
            setRaw(initialRaw);
            setHidden(true);
          }}
        >
          🙈 Hide Estimate
        </button>
      )}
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
  isLocked?: boolean;
  autoHideOnLock?: boolean;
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
  isLocked = false,
  autoHideOnLock = true,
  onSubmit,
}: PlayerBetTrayProps) {
  const [choice, setChoice] = useState(initialChoice);
  const [token, setToken] = useState<number | null>(initialToken);
  const [hidden, setHidden] = useState<boolean>(Boolean(isLocked && autoHideOnLock));
  const usedSet = new Set(usedTokens);

  useEffect(() => {
    setChoice(initialChoice);
    setToken(initialToken);
  }, [initialChoice, initialToken, mode]);

  useEffect(() => {
    if (!isLocked) setHidden(false);
  }, [isLocked]);

  const fallbackSlots = Array.from({ length: Math.max(2, playerCount + 1) }, (_, i) => ({
    id: `S${i}`,
    label: i === 0 ? 'Slot S0 (< lowest)' : `Slot S${i}`,
  }));

  const handleConfirm = () => {
    if (!choice || token === null || usedSet.has(token)) return;
    onSubmit(choice, token);
    if (autoHideOnLock) setHidden(true);
  };

  if (hidden && choice && token !== null) {
    const choiceLabel = formatChoiceLabel(mode, choice, numberLine);
    return (
      <div className="stack">
        <div className="row-between">
          <h3>{ROUND_MODE_LABELS[mode]}</h3>
          <span className="pill">{playerName}</span>
        </div>
        <div className="card-subtle stack" style={{ textAlign: 'center', alignItems: 'center' }}>
          <span className="pill pill-success">✓ Bet Locked In</span>
          <p className="muted">
            Choice: <strong>{choiceLabel}</strong>
          </p>
          <p className="muted">
            Confidence token: <strong>🔒 Hidden</strong>
          </p>
        </div>
        <button type="button" className="btn-block" onClick={() => setHidden(false)}>
          👁 Show / Change Bet
        </button>
      </div>
    );
  }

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
              : 'Skipped Host sync QR? Check the Host table for the valid slot ID (fewer slots if estimates tied):'}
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
        <ModeChoiceGrid mode={mode} selected={choice} onSelect={setChoice} />
      )}

      <div className="stack">
        <div className="row-between">
          <span className="tiny" style={{ fontWeight: 700 }}>
            Confidence Token (single-use)
          </span>
          <span className="tiny">
            {tokenValues.filter((v) => !usedSet.has(v)).length} left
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
      {isLocked && autoHideOnLock && (
        <button
          type="button"
          className="btn-sm btn-block"
          onClick={() => {
            setChoice(initialChoice);
            setToken(initialToken);
            setHidden(true);
          }}
        >
          🙈 Hide Bet
        </button>
      )}
    </div>
  );
}
