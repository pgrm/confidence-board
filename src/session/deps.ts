import { randomId } from '../engine/reducer';
import type { ClientRpc, HostSnapshot } from '../engine/types';
import type { CandidateStats } from '../protocol/diagnostics';
import { getAppBaseUrl } from '../protocol/qrLink';
import {
  browserStorageAdapter,
  type StorageAdapter,
} from '../protocol/storage';
import {
  LocalWebRtcPeer,
  isWebRtcSupported,
  type LocalWebRtcCallbacks,
} from '../protocol/webrtc';

export type { StorageAdapter };

export interface PeerLike {
  readonly isOpen: boolean;
  createOfferToken(): Promise<string>;
  acceptOfferAndCreateAnswer(offerToken: string): Promise<string>;
  acceptAnswerToken(answerToken: string): Promise<void>;
  send(msg: ClientRpc | HostSnapshot): boolean;
  close(notify?: boolean, reason?: string): void;
  getOfferUfrag?(): string | null;
  getDiagnostics?(): {
    candidateStats: CandidateStats | null;
    iceState: string;
    connectionState: string;
  };
}

export interface PeerFactory {
  isSupported(): boolean;
  create(callbacks: LocalWebRtcCallbacks): PeerLike;
}

export interface SessionClock {
  now(): number;
}

export interface IdGenerator {
  nextId(prefix: string, length?: number): string;
}

export interface SessionDeps {
  storage: StorageAdapter;
  peers: PeerFactory;
  clock: SessionClock;
  ids: IdGenerator;
  getBaseUrl: () => string | null;
  /** Delay before automatically spinning up the next Lobby Offer QR after a C1: upgrade starts. */
  nextOfferDelayMs?: number;
}

export interface Banner {
  kind: 'success' | 'warn' | 'error';
  text: string;
  showDiagnostics?: boolean;
}

export interface QrPayload {
  title: string;
  subtitle: string;
  value: string;
  kind?: 'join_return' | 'rpc';
}

export const defaultPeerFactory: PeerFactory = {
  isSupported: isWebRtcSupported,
  create: (callbacks) => new LocalWebRtcPeer(callbacks),
};

export const systemClock: SessionClock = {
  now: () => Date.now(),
};

export const cryptoIdGenerator: IdGenerator = {
  nextId: (prefix, length) => randomId(prefix, length),
};

export const defaultSessionDeps: SessionDeps = {
  storage: browserStorageAdapter,
  peers: defaultPeerFactory,
  clock: systemClock,
  ids: cryptoIdGenerator,
  getBaseUrl: () => getAppBaseUrl(),
};
