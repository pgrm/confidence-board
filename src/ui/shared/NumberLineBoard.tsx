import type { NumberLineState } from '../../engine/types';

interface NumberLinePlayerRef {
  id: string;
  name: string;
  color: string;
}

interface NumberLineBoardProps {
  numberLine: NumberLineState;
  players?: NumberLinePlayerRef[];
}

export function NumberLineBoard({ numberLine, players = [] }: NumberLineBoardProps) {
  const playerMap = new Map(players.map((p) => [p.id, p]));

  return (
    <div className="number-line">
      {numberLine.slots.map((slot, idx) => {
        const markerAfter = numberLine.markers[idx];
        return (
          <div key={slot.id} className="stack" style={{ gap: 6 }}>
            <div className="nl-slot">
              <span>{slot.label}</span>
              <span className="pill">{slot.id}</span>
            </div>
            {markerAfter && (
              <div className="nl-marker">
                <span>{markerAfter.display}</span>
                <span className="row-wrap" style={{ gap: 4 }}>
                  {markerAfter.playerIds.map((pid) => {
                    const p = playerMap.get(pid);
                    if (!p) return null;
                    return (
                      <span key={pid} className="pill">
                        <span className="seat-dot" style={{ background: p.color }} />
                        {p.name}
                      </span>
                    );
                  })}
                </span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
