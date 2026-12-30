import {
  HEX_COLOR_PATTERN,
  MAX_NAME_LENGTH,
  MODE_CHOICES,
  truncateCodePoints,
  type ActiveRoundState,
  type RoomState,
} from './types';

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function randomId(prefix: string, length = 8): string {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < length; i++) {
    out += CROCKFORD_ALPHABET[bytes[i]! % CROCKFORD_ALPHABET.length];
  }
  return prefix ? `${prefix}_${out}` : out;
}

export function emptyActiveRound(readerPlayerId: string | null = null): ActiveRoundState {
  return {
    mode: null,
    readerPlayerId,
    estimates: {},
    numberLine: null,
    bets: {},
    correctAnswer: null,
    correctNumber: null,
    outcomes: null,
  };
}

export function bumpRev(state: RoomState): RoomState {
  return { ...state, rev: state.rev + 1 };
}

export function sanitizeColor(color: unknown, fallback: string): string {
  return typeof color === 'string' && HEX_COLOR_PATTERN.test(color) ? color : fallback;
}

export function sanitizeName(name: unknown, fallback: string): string {
  if (typeof name !== 'string') return fallback;
  const trimmed = truncateCodePoints(name.trim(), MAX_NAME_LENGTH).trim();
  return trimmed || fallback;
}

export function validateBetChoice(
  state: RoomState,
  choice: string,
): { valid: boolean; normalized: string; error?: string } {
  const normChoice = choice.trim().toUpperCase();
  if (!normChoice) {
    return { valid: false, normalized: normChoice, error: 'Missing answer choice.' };
  }
  const activeMode = state.activeRound.mode;
  if (!activeMode) {
    return { valid: false, normalized: normChoice, error: 'No active round mode selected.' };
  }
  const validChoices =
    activeMode === 'number_line'
      ? new Set((state.activeRound.numberLine?.slots ?? []).map((s) => s.id.toUpperCase()))
      : new Set(MODE_CHOICES[activeMode].map((c) => c.value.toUpperCase()));
  if (!validChoices.has(normChoice)) {
    return {
      valid: false,
      normalized: normChoice,
      error: `Invalid choice "${choice}" for ${activeMode.replace('_', ' ')}.`,
    };
  }
  return { valid: true, normalized: normChoice };
}
