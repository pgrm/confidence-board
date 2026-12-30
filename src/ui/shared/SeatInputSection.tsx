import { LocalHandoff, type HandoffSeat } from '../LocalHandoff';

interface SeatInputSectionProps<T extends HandoffSeat> {
  handoffKey: string;
  seats: T[];
  actionLabel: string;
  renderSingle: (seat: T) => React.ReactNode;
  renderMulti: (seat: T, onDone: () => void) => React.ReactNode;
  onAllDone?: () => void;
  allDoneLabel?: string;
}

/**
 * Unifies single-seat direct tray vs multi-seat LocalHandoff privacy curtain.
 * Keys LocalHandoff by round/mode/phase so direct Round N -> N+1 jumps always
 * reset the privacy curtain.
 */
export function SeatInputSection<T extends HandoffSeat>({
  handoffKey,
  seats,
  actionLabel,
  renderSingle,
  renderMulti,
  onAllDone,
  allDoneLabel,
}: SeatInputSectionProps<T>) {
  if (seats.length === 0) return null;
  if (seats.length === 1) {
    return (
      <div key={handoffKey} className="card">
        {renderSingle(seats[0]!)}
      </div>
    );
  }
  return (
    <div className="card">
      <LocalHandoff
        key={handoffKey}
        actionLabel={actionLabel}
        seats={seats}
        renderSeat={(seat, onDone) => renderMulti(seat as T, onDone)}
        onAllDone={onAllDone}
        allDoneLabel={allDoneLabel}
      />
    </div>
  );
}
