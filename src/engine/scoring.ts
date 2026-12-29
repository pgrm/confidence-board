import type {
  EstimateEntry,
  NumberLineMarker,
  NumberLineSlot,
  NumberLineState,
  RoomState,
  RoundOutcome,
} from './types';
import { formatNumberCompact } from './numberParser';

/**
 * Sorts player estimates ascending, collapses exact duplicate values into shared
 * markers, and constructs k+1 ordered interval slots:
 *   S0: < m_0
 *   Si: m_{i-1} – m_i
 *   Sk: > m_{k-1}
 */
export function buildNumberLine(estimates: EstimateEntry[]): NumberLineState {
  const sorted = [...estimates].sort((a, b) => a.value - b.value);
  const markers: NumberLineMarker[] = [];

  for (const entry of sorted) {
    const prev = markers[markers.length - 1];
    if (prev && prev.value === entry.value) {
      if (!prev.playerIds.includes(entry.playerId)) {
        prev.playerIds.push(entry.playerId);
      }
    } else {
      markers.push({
        value: entry.value,
        display: entry.display || formatNumberCompact(entry.value),
        playerIds: [entry.playerId],
      });
    }
  }

  const slots: NumberLineSlot[] = [];
  if (markers.length === 0) {
    return { markers, slots };
  }

  const first = markers[0]!;
  slots.push({
    id: 'S0',
    label: `< ${first.display}`,
    min: null,
    max: first.value,
  });

  for (let i = 1; i < markers.length; i++) {
    const prev = markers[i - 1]!;
    const curr = markers[i]!;
    slots.push({
      id: `S${i}`,
      label: `${prev.display} – ${curr.display}`,
      min: prev.value,
      max: curr.value,
    });
  }

  const last = markers[markers.length - 1]!;
  slots.push({
    id: `S${markers.length}`,
    label: `> ${last.display}`,
    min: last.value,
    max: null,
  });

  return { markers, slots };
}

/**
 * Boundary-inclusive check: if the true answer lands exactly on a marker,
 * any adjacent slot touching that marker wins.
 */
export function isNumberLineSlotWinning(slot: NumberLineSlot, actual: number): boolean {
  if (slot.min === null && slot.max !== null) {
    return actual <= slot.max;
  }
  if (slot.min !== null && slot.max === null) {
    return actual >= slot.min;
  }
  if (slot.min !== null && slot.max !== null) {
    return actual >= slot.min && actual <= slot.max;
  }
  return false;
}

export function evaluateRoundOutcomes(
  state: RoomState,
  correctAnswer: string,
  correctNumber?: number,
): Record<string, RoundOutcome> {
  const mode = state.activeRound.mode;
  const outcomes: Record<string, RoundOutcome> = {};
  const normalizedTarget = correctAnswer.trim().toUpperCase();

  for (const player of state.players) {
    const bet = state.activeRound.bets[player.id];
    if (!bet) continue;

    let autoCorrect = false;
    if (mode === 'number_line' && state.activeRound.numberLine) {
      const slot = state.activeRound.numberLine.slots.find((s) => s.id === bet.choice);
      if (slot && correctNumber !== undefined && Number.isFinite(correctNumber)) {
        autoCorrect = isNumberLineSlotWinning(slot, correctNumber);
      } else {
        autoCorrect = bet.choice.trim().toUpperCase() === normalizedTarget;
      }
    } else {
      autoCorrect = bet.choice.trim().toUpperCase() === normalizedTarget;
    }

    outcomes[player.id] = {
      playerId: player.id,
      choice: bet.choice,
      token: bet.token,
      autoCorrect,
      finalCorrect: autoCorrect,
      overridden: false,
    };
  }

  return outcomes;
}
