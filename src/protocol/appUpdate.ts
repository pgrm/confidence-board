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

async function getAppRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return undefined;
  const sw = navigator.serviceWorker;
  if (typeof sw.getRegistration === 'function') {
    const reg = await sw.getRegistration();
    if (reg) return reg;
  }
  if (typeof sw.getRegistrations === 'function' && typeof window !== 'undefined') {
    const appScope = new URL('./', window.location.href).href;
    const regs = await sw.getRegistrations();
    return regs.find((r) => r.scope === appScope);
  }
  return undefined;
}

export async function checkForAppUpdate(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return;
  try {
    const reg = await getAppRegistration();
    await reg?.update().catch(() => {});
  } catch {
    // ignore offline / restricted browser errors
  }
}

export async function forceRefreshLatestVersion(): Promise<void> {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  url.searchParams.set('_v', String(Date.now()));

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('Offline — keeping cached app available.');
  }
  if (typeof fetch === 'function') {
    let resp: Response;
    try {
      resp = await fetch(url.toString(), { cache: 'no-store' });
    } catch {
      throw new Error('Unable to reach server — keeping cached app available.');
    }
    if (!resp.ok) {
      throw new Error(`Refresh failed (HTTP ${resp.status}) — keeping cached app available.`);
    }
  }

  let scope: string | undefined;
  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    try {
      const reg = await getAppRegistration();
      scope = reg?.scope;
      await reg?.unregister().catch(() => false);
    } catch {
      // continue to cache clear + reload
    }
  }

  if (scope && typeof caches !== 'undefined' && typeof caches.keys === 'function') {
    try {
      const keys = await caches.keys();
      const appKeys = keys.filter((key) => key.endsWith(scope!));
      await Promise.all(appKeys.map((key) => caches.delete(key).catch(() => false)));
    } catch {
      // continue to reload
    }
  }

  window.location.replace(url.toString());
}

export function watchServiceWorkerUpdates(onUpdateReady: () => void): () => void {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) {
    return () => {};
  }

  const sw = navigator.serviceWorker;
  let hasController = Boolean(sw.controller);
  let disposed = false;
  let notified = false;
  const cleanups = new Set<() => void>();

  const notify = () => {
    if (disposed || notified) return;
    notified = true;
    onUpdateReady();
  };

  const onControllerChange = () => {
    if (!hasController) {
      hasController = true;
      return;
    }
    notify();
  };
  sw.addEventListener?.('controllerchange', onControllerChange);
  cleanups.add(() => sw.removeEventListener?.('controllerchange', onControllerChange));

  const watchRegistration = (reg: ServiceWorkerRegistration) => {
    if (disposed) return;
    if (reg.waiting && hasController) {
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
        if (installing.state === 'installed' && hasController) {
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

  getAppRegistration()
    .then((reg) => {
      if (reg) watchRegistration(reg);
    })
    .catch(() => {});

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
