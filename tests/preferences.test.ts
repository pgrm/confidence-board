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
    expect(loadUserPreferences(store)).toEqual(DEFAULT_USER_PREFERENCES);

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
        wakeLockEnabled: true,
        lastHostMode: 'display',
      },
      store,
    );

    const loaded = loadUserPreferences(store);
    expect(loaded.hostName).toBe('Alex');
    expect(loaded.hostColor).toBe('#f43f5e');
    expect(loaded.playerSeats).toEqual([
      { name: 'Bob', color: '#10b981' },
      { name: 'Carol', color: '#10b981' },
    ]);
    expect(loaded.tokenValues).toEqual([2, 5, 10]);
    expect(loaded.totalRounds).toBe(3);
    expect(loaded.wakeLockEnabled).toBe(true);
    expect(loaded.lastHostMode).toBe('display');

    const session = createDefaultPlayerSession(undefined, store);
    expect(session.seats.map((s) => s.name)).toEqual(['Bob', 'Carol']);

    resetUserPreferences(store);
    expect(loadUserPreferences(store)).toEqual(DEFAULT_USER_PREFERENCES);
  });

  it('recovers cleanly from corrupt JSON in storage', () => {
    const store = createMem();
    store.setItem(PREFERENCES_KEY, '{broken');
    expect(loadUserPreferences(store)).toEqual(DEFAULT_USER_PREFERENCES);
    expect(store.getItem(PREFERENCES_KEY)).toBeNull();
  });
});
