import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { RoomState } from '../engine/types';
import type { PlayerSession } from '../protocol/storage';
import { HostController, type HostViewSnapshot } from './hostController';
import { PlayerController, type PlayerViewSnapshot } from './playerController';

export function useHostController(initialState: RoomState): {
  controller: HostController;
  view: HostViewSnapshot;
} {
  const ref = useRef<HostController | null>(null);
  if (!ref.current) {
    ref.current = new HostController(initialState);
  }
  const controller = ref.current;

  useEffect(() => {
    controller.activate();
    return () => {
      controller.deactivate();
    };
  }, [controller]);

  const view = useSyncExternalStore(controller.subscribe, controller.getViewSnapshot);
  return { controller, view };
}

export function usePlayerController(initialSession: PlayerSession): {
  controller: PlayerController;
  view: PlayerViewSnapshot;
} {
  const ref = useRef<PlayerController | null>(null);
  if (!ref.current) {
    ref.current = new PlayerController(initialSession);
  }
  const controller = ref.current;

  useEffect(() => {
    controller.activate();
    return () => {
      controller.deactivate();
    };
  }, [controller]);

  const view = useSyncExternalStore(controller.subscribe, controller.getViewSnapshot);
  return { controller, view };
}
