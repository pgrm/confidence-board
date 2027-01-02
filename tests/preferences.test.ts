import { describe, expect, it } from 'vitest';
import {
  DEFAULT_USER_PREFERENCES,
  PREFERENCES_KEY,
  loadUserPreferences,
  resetUserPreferences,
  saveUserPreferences,
} from '../src/protocol/preferences';
import type { StorageAdapter } from '../src/protocol/storage';
import { createDefaultPlayerSession } from '../src/session/playerController';

function createMem(): StorageAdapter & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

describe('localStorage user preferences', () => {
  it('saves, loads, sanitizes, and resets host/player defaults', () => {
    const store = createMem();
    const initial = loadUserPreferences(store, () => 0.25);
    expect(initial.wakeLockEnabled).toBe(true);
    expect(initial.hostColor).not.toBe(initial.playerSeats[0]!.color);
    // Persisted immediately so subsequent opens keep the random color until changed manually
    expect(loadUserPreferences(store, () => 0.99).hostColor).toBe(initial.hostColor);

    saveUserPreferences(
      {
        hostName: '  Alex  ',
        hostColor: '#f43f5e',
        playerSeats: [
          { name: 'Bob', color: '#10b981' },
          { name: 'Carol', color: 'not-a-hex' },
        ],
        tokenValues: [10, 2, 5, -1, 5],
        totalRounds: 99,
        wakeLockEnabled: false,
        lastHostMode: 'display',
      },
      store,
    );

    const loaded = loadUserPreferences(store);
    expect(loaded.hostName).toBe('Alex');
    expect(loaded.hostColor).toBe('#f43f5e');
    expect(loaded.playerSeats[0]).toEqual({ name: 'Bob', color: '#10b981' });
    expect(loaded.playerSeats[1]!.name).toBe('Carol');
    expect(loaded.playerSeats[1]!.color).not.toBe('#10b981');
    expect(loaded.tokenValues).toEqual([2, 5, 10]);
    expect(loaded.totalRounds).toBe(3);
    expect(loaded.wakeLockEnabled).toBe(false);
    expect(loaded.lastHostMode).toBe('display');

    const session = createDefaultPlayerSession(undefined, store);
    expect(session.seats.map((s) => s.name)).toEqual(['Bob', 'Carol']);
    expect(new Set(session.seats.map((s) => s.color.toLowerCase())).size).toBe(2);

    resetUserPreferences(store);
    const afterReset = loadUserPreferences(store, () => 0.75);
    expect(afterReset.hostName).toBe('');
    expect(afterReset.wakeLockEnabled).toBe(DEFAULT_USER_PREFERENCES.wakeLockEnabled);
    expect(afterReset.hostColor).not.toBe(afterReset.playerSeats[0]!.color);
  });

  it('recovers cleanly from corrupt JSON in storage', () => {
    const store = createMem();
    store.setItem(PREFERENCES_KEY, '{broken');
    const recovered = loadUserPreferences(store, () => 0.5);
    expect(recovered.hostName).toBe('');
    expect(recovered.wakeLockEnabled).toBe(true);
    expect(recovered.hostColor).not.toBe(recovered.playerSeats[0]!.color);
    // Re-persisted with valid JSON
    expect(store.getItem(PREFERENCES_KEY)).not.toBeNull();
    expect(loadUserPreferences(store, () => 0.1).hostColor).toBe(recovered.hostColor);
  });
});
