import { describe, expect, it } from 'vitest';
import { buildNumberLine, evaluateRoundOutcomes, isNumberLineSlotWinning } from '../src/engine/scoring';
import {
  addHostLocalPlayer,
  createInitialRoom,
  revealEstimates,
  selectRoundMode,
  startGame,
  startNumberLineBetting,
  submitHostLocalBets,
  submitHostLocalEstimates,
} from '../src/engine/reducer';

describe('buildNumberLine', () => {
  it('sorts estimates, collapses duplicates, and builds k+1 slots', () => {
    const nl = buildNumberLine([
      { playerId: 'p2', value: 100, display: '100' },
      { playerId: 'p1', value: 10, display: '10' },
      { playerId: 'p3', value: 100, display: '100' },
      { playerId: 'p4', value: 50, display: '50' },
    ]);

    expect(nl.markers).toHaveLength(3);
    expect(nl.markers[0]).toEqual({ value: 10, display: '10', playerIds: ['p1'] });
    expect(nl.markers[1]).toEqual({ value: 50, display: '50', playerIds: ['p4'] });
    expect(nl.markers[2]).toEqual({ value: 100, display: '100', playerIds: ['p2', 'p3'] });

    expect(nl.slots).toHaveLength(4);
    expect(nl.slots.map((s) => s.id)).toEqual(['S0', 'S1', 'S2', 'S3']);
    expect(nl.slots[0]?.label).toBe('< 10');
    expect(nl.slots[1]?.label).toBe('10 – 50');
    expect(nl.slots[2]?.label).toBe('50 – 100');
    expect(nl.slots[3]?.label).toBe('> 100');
  });

  it('evaluates inclusive boundary wins on exact marker hits', () => {
    const nl = buildNumberLine([
      { playerId: 'p1', value: 10, display: '10' },
      { playerId: 'p2', value: 50, display: '50' },
    ]);
    // Exact hit on 10 wins both S0 (< 10) and S1 (10 – 50)
    expect(isNumberLineSlotWinning(nl.slots[0]!, 10)).toBe(true);
    expect(isNumberLineSlotWinning(nl.slots[1]!, 10)).toBe(true);
    expect(isNumberLineSlotWinning(nl.slots[2]!, 10)).toBe(false);

    // Strictly inside S1
    expect(isNumberLineSlotWinning(nl.slots[0]!, 25)).toBe(false);
    expect(isNumberLineSlotWinning(nl.slots[1]!, 25)).toBe(true);
    expect(isNumberLineSlotWinning(nl.slots[2]!, 25)).toBe(false);

    // Above max
    expect(isNumberLineSlotWinning(nl.slots[2]!, 999)).toBe(true);
  });
});

describe('evaluateRoundOutcomes', () => {
  it('scores Number Line bets by slot proximity', () => {
    let state = createInitialRoom('Alice');
    state = addHostLocalPlayer(state, 'Bob');
    state = startGame(state);
    state = selectRoundMode(state, 'number_line');

    const [p1, p2] = state.players;
    state = submitHostLocalEstimates(state, [
      { playerId: p1!.id, value: 100, display: '100' },
      { playerId: p2!.id, value: 500, display: '500' },
    ]);
    state = revealEstimates(state);
    state = startNumberLineBetting(state);
    state = submitHostLocalBets(state, [
      { playerId: p1!.id, choice: 'S1', token: 8 },
      { playerId: p2!.id, choice: 'S2', token: 5 },
    ]);

    const outcomes = evaluateRoundOutcomes(state, 'S1', 250);
    expect(outcomes[p1!.id]?.autoCorrect).toBe(true);
    expect(outcomes[p1!.id]?.finalCorrect).toBe(true);
    expect(outcomes[p2!.id]?.autoCorrect).toBe(false);
    expect(outcomes[p2!.id]?.overridden).toBe(false);
  });
});
