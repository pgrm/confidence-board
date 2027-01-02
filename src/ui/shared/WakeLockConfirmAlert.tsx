interface WakeLockConfirmAlertProps {
  message: string;
  onKeepOn: () => void;
  onDisableAnyway: () => void;
}

export function WakeLockConfirmAlert({
  message,
  onKeepOn,
  onDisableAnyway,
}: WakeLockConfirmAlertProps) {
  return (
    <div className="alert alert-warn stack" role="alert">
      <span>{message}</span>
      <div className="grid-2">
        <button type="button" className="btn-sm btn-primary" onClick={onKeepOn}>
          Keep Awake On
        </button>
        <button type="button" className="btn-sm btn-danger" onClick={onDisableAnyway}>
          Disable Anyway
        </button>
      </div>
    </div>
  );
}
