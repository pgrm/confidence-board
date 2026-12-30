/**
 * App version reporting, service worker update detection, and 1-tap force-refresh.
 * Preserves localStorage (saved game, name, color) and window.location.hash.
 */

export function getRunningAppVersion(): string {
  try {
    return typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : 'dev';
  } catch {
    return 'dev';
  }
}

export async function checkForAppUpdate(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker?.getRegistrations) return;
  try {
    const regs = await navigator.serviceWorker.getRegistrations();
    await Promise.all(regs.map((reg) => reg.update().catch(() => {})));
  } catch {
    // ignore offline / restricted browser errors
  }
}

export async function forceRefreshLatestVersion(): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.serviceWorker?.getRegistrations) {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((reg) => reg.unregister().catch(() => false)));
    } catch {
      // continue to cache clear + reload
    }
  }

  if (typeof caches !== 'undefined' && typeof caches.keys === 'function') {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key).catch(() => false)));
    } catch {
      // continue to reload
    }
  }

  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  url.searchParams.set('_v', String(Date.now()));
  window.location.replace(url.toString());
}

export function watchServiceWorkerUpdates(onUpdateReady: () => void): () => void {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) {
    return () => {};
  }

  const sw = navigator.serviceWorker;
  const hadControllerAtMount = Boolean(sw.controller);
  let disposed = false;
  let notified = false;
  const cleanups = new Set<() => void>();

  const notify = () => {
    if (disposed || notified) return;
    notified = true;
    onUpdateReady();
  };

  const onControllerChange = () => {
    if (hadControllerAtMount) notify();
  };
  sw.addEventListener?.('controllerchange', onControllerChange);
  cleanups.add(() => sw.removeEventListener?.('controllerchange', onControllerChange));

  const watchRegistration = (reg: ServiceWorkerRegistration) => {
    if (disposed) return;
    if (reg.waiting && hadControllerAtMount) {
      notify();
      return;
    }

    const onUpdateFound = () => {
      const installing = reg.installing;
      if (!installing) return;
      const cleanupState = () => {
        installing.removeEventListener('statechange', onStateChange);
        cleanups.delete(cleanupState);
      };
      const onStateChange = () => {
        if (installing.state === 'installed' && hadControllerAtMount) {
          cleanupState();
          notify();
        } else if (installing.state === 'redundant') {
          cleanupState();
        }
      };
      installing.addEventListener('statechange', onStateChange);
      cleanups.add(cleanupState);
    };

    reg.addEventListener('updatefound', onUpdateFound);
    cleanups.add(() => reg.removeEventListener('updatefound', onUpdateFound));
  };

  if (sw.getRegistrations) {
    sw.getRegistrations()
      .then((regs) => {
        for (const reg of regs) watchRegistration(reg);
      })
      .catch(() => {});
  }

  void checkForAppUpdate();

  if (typeof document !== 'undefined') {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void checkForAppUpdate();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    cleanups.add(() => document.removeEventListener('visibilitychange', onVisibilityChange));
  }

  return () => {
    disposed = true;
    for (const fn of Array.from(cleanups)) fn();
    cleanups.clear();
  };
}
