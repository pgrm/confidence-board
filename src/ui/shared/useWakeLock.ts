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
}

function isWakeLockSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof (navigator as NavigatorWithWakeLock).wakeLock?.request === 'function'
  );
}

/**
 * Manages the Screen Wake Lock API safely for Table Display Only mode.
 * Re-acquires on tab visibility return and always releases on disable/unmount.
 */
export function useWakeLock(allowed = true): WakeLockState {
  const [supported] = useState<boolean>(() => isWakeLockSupported());
  const [enabled, setEnabled] = useState(false);
  const [active, setActive] = useState(false);
  const sentinelRef = useRef<WakeLockSentinelLike | null>(null);
  const releaseHandlerRef = useRef<(() => void) | null>(null);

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

  const acquire = useCallback(async () => {
    if (!supported || !allowed || sentinelRef.current) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    try {
      const sentinel = await (navigator as NavigatorWithWakeLock).wakeLock!.request('screen');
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
    } catch {
      setActive(false);
    }
  }, [supported, allowed]);

  useEffect(() => {
    if (!enabled || !allowed || !supported) {
      void releaseCurrent();
      return;
    }

    let cancelled = false;
    void acquire().then(() => {
      if (cancelled) void releaseCurrent();
    });

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void acquire();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
      void releaseCurrent();
    };
  }, [enabled, allowed, supported, acquire, releaseCurrent]);

  const toggle = useCallback(() => {
    if (!supported || !allowed) return;
    setEnabled((prev) => !prev);
  }, [supported, allowed]);

  return { supported, enabled, active, toggle };
}
