import { emptyActiveRound } from './helpers';
import type {
  CompletedGameRecord,
  Device,
  GameStanding,
  Player,
  RoomState,
  TableLeaderboardEntry,
} from './types';

function resetPlayersForNewGame(players: Player[]): Player[] {
  return players.map((p) => ({
    ...p,
    usedTokens: [],
    keptTokens: [],
    discardedTokens: [],
    score: 0,
  }));
}

/**
 * Standard competition ranking (1, 1, 3) for a single game's final standings.
 */
export function computeCompetitionStandings(players: Player[]): GameStanding[] {
  const ordered = [...players].sort(
    (a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  const standings: GameStanding[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const p = ordered[i]!;
    const prev = i > 0 ? standings[i - 1] : undefined;
    const rank = prev && prev.score === p.score ? prev.rank : i + 1;
    standings.push({
      playerId: p.id,
      name: p.name,
      color: p.color,
      score: p.score,
      rank,
      won: rank === 1,
    });
  }
  return standings;
}

/**
 * Aggregates cumulative wins, games played, and total points across completed games at a Table.
 */
export function computeTableLeaderboard(
  players: Player[],
  completedGames: CompletedGameRecord[],
): TableLeaderboardEntry[] {
  const byId = new Map<string, Omit<TableLeaderboardEntry, 'rank'>>();
  const activeIds = new Set(players.map((p) => p.id));

  for (const p of players) {
    byId.set(p.id, {
      playerId: p.id,
      name: p.name,
      color: p.color,
      gamesWon: 0,
      gamesPlayed: 0,
      totalPoints: 0,
      active: true,
    });
  }

  for (const game of completedGames) {
    for (const s of game.standings) {
      const existing = byId.get(s.playerId);
      if (existing) {
        existing.gamesPlayed += 1;
        existing.totalPoints += s.score;
        if (s.won) existing.gamesWon += 1;
      } else {
        byId.set(s.playerId, {
          playerId: s.playerId,
          name: s.name,
          color: s.color,
          gamesWon: s.won ? 1 : 0,
          gamesPlayed: 1,
          totalPoints: s.score,
          active: activeIds.has(s.playerId),
        });
      }
    }
  }

  const sorted = Array.from(byId.values()).sort(
    (a, b) =>
      b.gamesWon - a.gamesWon ||
      b.totalPoints - a.totalPoints ||
      a.name.localeCompare(b.name) ||
      a.playerId.localeCompare(b.playerId),
  );

  const ranked: TableLeaderboardEntry[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i]!;
    const prev = i > 0 ? ranked[i - 1] : undefined;
    const sameTie =
      prev && prev.gamesWon === entry.gamesWon && prev.totalPoints === entry.totalPoints;
    ranked.push({
      ...entry,
      rank: sameTie ? prev.rank : i + 1,
    });
  }
  return ranked;
}

/**
 * Starts the next game at the same persistent Table while keeping all players & live Wi-Fi connected.
 */
export function startNextGame(state: RoomState): RoomState {
  if (state.phase !== 'finished' || state.players.length === 0) return state;
  const nextPlayers = resetPlayersForNewGame(state.players);
  const nextCursor = (state.readerCursor + 1) % nextPlayers.length;
  const nextReaderId = nextPlayers[nextCursor]?.id ?? null;
  return {
    ...state,
    rev: state.rev + 1,
    gameNumber: (state.gameNumber || 1) + 1,
    round: 1,
    readerCursor: nextCursor,
    phase: 'mode_select',
    players: nextPlayers,
    history: [],
    activeRound: emptyActiveRound(nextReaderId),
  };
}

/**
 * Returns a finished Table back to Lobby so seats can be added/removed/changed before the next game,
 * while keeping completedGames history and connected Live Wi-Fi devices intact.
 */
export function returnToTableLobby(state: RoomState): RoomState {
  if (state.phase !== 'finished') return state;
  const nextDevices: Record<string, Device> = {};
  for (const [id, dev] of Object.entries(state.devices)) {
    nextDevices[id] = dev.isHost ? dev : { ...dev, lockedSeats: false };
  }
  return {
    ...state,
    rev: state.rev + 1,
    gameNumber: (state.gameNumber || 1) + 1,
    round: 0,
    phase: 'lobby',
    devices: nextDevices,
    players: resetPlayersForNewGame(state.players),
    history: [],
    activeRound: emptyActiveRound(null),
  };
}
