import { useCallback, useEffect, useRef, useState } from 'react';

interface WakeLockSentinelLike {
  released: boolean;
  release(): Promise<void>;
  addEventListener(type: 'release', listener: () => void): void;
  removeEventListener(type: 'release', listener: () => void): void;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>;
  };
}

export interface WakeLockState {
  supported: boolean;
  enabled: boolean;
  active: boolean;
  toggle: () => void;
  setEnabled: (next: boolean) => void;
}

function isWakeLockSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof (navigator as NavigatorWithWakeLock).wakeLock?.request === 'function'
  );
}

/**
 * Manages the Screen Wake Lock API safely for Table Display Only mode.
 * Uses a monotonic generation counter so concurrent acquire() calls (StrictMode,
 * rapid toggles, visibilitychange) never leak or prematurely release a newer sentinel.
 */
export function useWakeLock(allowed = true): WakeLockState {
  const [supported] = useState<boolean>(() => isWakeLockSupported());
  const [enabled, setEnabled] = useState(false);
  const [active, setActive] = useState(false);
  const sentinelRef = useRef<WakeLockSentinelLike | null>(null);
  const releaseHandlerRef = useRef<(() => void) | null>(null);
  const generationRef = useRef(0);
  const inFlightRef = useRef(false);
  const retryWantedRef = useRef(false);
  const wantedRef = useRef(false);

  const releaseCurrent = useCallback(async () => {
    const sentinel = sentinelRef.current;
    const handler = releaseHandlerRef.current;
    sentinelRef.current = null;
    releaseHandlerRef.current = null;
    if (sentinel && handler) {
      sentinel.removeEventListener('release', handler);
    }
    setActive(false);
    if (sentinel && !sentinel.released) {
      try {
        await sentinel.release();
      } catch {
        // Ignore release errors on backgrounded/unsupported contexts
      }
    }
  }, []);

  const acquire = useCallback(
    async (gen: number) => {
      if (!supported || !allowed || sentinelRef.current) return;
      if (inFlightRef.current) {
        retryWantedRef.current = true;
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      inFlightRef.current = true;
      retryWantedRef.current = false;
      let sentinel: WakeLockSentinelLike | null = null;
      let shouldRetry = false;
      try {
        sentinel = await (navigator as NavigatorWithWakeLock).wakeLock!.request('screen');
      } catch {
        if (generationRef.current === gen) {
          setActive(false);
        } else if (retryWantedRef.current && wantedRef.current && generationRef.current > gen) {
          retryWantedRef.current = false;
          shouldRetry = true;
        }
      } finally {
        inFlightRef.current = false;
      }

      if (!sentinel) {
        if (shouldRetry && wantedRef.current && generationRef.current > gen) {
          void acquire(generationRef.current);
        }
        return;
      }

      if (generationRef.current !== gen || sentinel.released) {
        if (!sentinel.released) {
          try {
            await sentinel.release();
          } catch {
            // ignore
          }
        }
        if (retryWantedRef.current && wantedRef.current && generationRef.current > gen) {
          retryWantedRef.current = false;
          void acquire(generationRef.current);
        }
        return;
      }

      const onRelease = () => {
        if (sentinelRef.current === sentinel) {
          sentinelRef.current = null;
          releaseHandlerRef.current = null;
          setActive(false);
        }
      };
      sentinelRef.current = sentinel;
      releaseHandlerRef.current = onRelease;
      sentinel.addEventListener('release', onRelease);
      setActive(true);
    },
    [supported, allowed],
  );

  useEffect(() => {
    const gen = ++generationRef.current;
    const isWanted = enabled && allowed && supported;
    wantedRef.current = isWanted;
    if (!isWanted) {
      retryWantedRef.current = false;
      void releaseCurrent();
      return;
    }

    void acquire(gen);

    const onVisibility = () => {
      if (document.visibilityState === 'visible' && generationRef.current === gen) {
        void acquire(gen);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      generationRef.current++;
      wantedRef.current = false;
      document.removeEventListener('visibilitychange', onVisibility);
      void releaseCurrent();
    };
  }, [enabled, allowed, supported, acquire, releaseCurrent]);

  const toggle = useCallback(() => {
    if (!supported || !allowed) return;
    setEnabled((prev) => !prev);
  }, [supported, allowed]);

  const setEnabledValue = useCallback(
    (next: boolean) => {
      if (!supported || !allowed) return;
      setEnabled(next);
    },
    [supported, allowed],
  );

  return { supported, enabled, active, toggle, setEnabled: setEnabledValue };
}
