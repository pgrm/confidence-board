import {
  hasOwn,
  type EstimateEntry,
  type NumberLineMarker,
  type NumberLineSlot,
  type NumberLineState,
  type RoomState,
  type RoundOutcome,
} from './types';
import { formatNumberCompact } from './numberParser';

/**
 * Builds k+1 ordered interval slots from strictly ascending markers.
 * Shared by both `buildNumberLine` and QR snapshot decompression.
 */
export function buildSlotsFromMarkers(markers: NumberLineMarker[]): NumberLineSlot[] {
  if (markers.length === 0) return [];
  const slots: NumberLineSlot[] = [];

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

  return slots;
}

/**
 * Disambiguates adjacent markers whose compact labels collide (e.g., 1,000,000 and 1,000,001
 * would both format as "1M" otherwise).
 */
export function disambiguateMarkerDisplays(markers: NumberLineMarker[]): NumberLineMarker[] {
  const counts = new Map<string, number>();
  for (const m of markers) {
    counts.set(m.display, (counts.get(m.display) ?? 0) + 1);
  }
  return markers.map((m) =>
    (counts.get(m.display) ?? 0) > 1
      ? {
          ...m,
          display:
            Math.abs(m.value) >= 1e15
              ? m.value.toPrecision(12)
              : m.value.toLocaleString('en-US', { maximumFractionDigits: 12 }),
        }
      : m,
  );
}

/**
 * Sorts player estimates ascending, collapses exact duplicate values into shared
 * markers, and constructs k+1 ordered interval slots.
 */
export function buildNumberLine(estimates: EstimateEntry[]): NumberLineState {
  const sorted = [...estimates].sort((a, b) => a.value - b.value);
  const rawMarkers: NumberLineMarker[] = [];

  for (const entry of sorted) {
    const prev = rawMarkers[rawMarkers.length - 1];
    if (prev && prev.value === entry.value) {
      if (!prev.playerIds.includes(entry.playerId)) {
        prev.playerIds.push(entry.playerId);
      }
    } else {
      rawMarkers.push({
        value: entry.value,
        display: formatNumberCompact(entry.value),
        playerIds: [entry.playerId],
      });
    }
  }

  const markers = disambiguateMarkerDisplays(rawMarkers);
  const slots = buildSlotsFromMarkers(markers);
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
    if (!hasOwn(state.activeRound.bets, player.id)) continue;
    const bet = state.activeRound.bets[player.id];
    if (!bet) continue;

    const betChoice = bet.choice.trim().toUpperCase();
    let autoCorrect = false;
    if (mode === 'number_line' && state.activeRound.numberLine) {
      const slot = state.activeRound.numberLine.slots.find(
        (s) => s.id.toUpperCase() === betChoice,
      );
      if (slot && correctNumber !== undefined && Number.isFinite(correctNumber)) {
        autoCorrect = isNumberLineSlotWinning(slot, correctNumber);
      } else {
        autoCorrect = betChoice === normalizedTarget;
      }
    } else {
      autoCorrect = betChoice === normalizedTarget;
    }

    outcomes[player.id] = {
      playerId: player.id,
      choice: betChoice,
      token: bet.token,
      autoCorrect,
      finalCorrect: autoCorrect,
      overridden: false,
    };
  }

  return outcomes;
}
