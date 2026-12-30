import type { Banner } from '../../session/deps';

interface AlertBannerProps {
  banner: Banner | null;
  onDismiss: () => void;
  onOpenDiagnostics?: () => void;
}

export function AlertBanner({ banner, onDismiss, onOpenDiagnostics }: AlertBannerProps) {
  if (!banner) return null;
  return (
    <div
      className={`alert alert-${banner.kind} row-between`}
      role={banner.kind === 'error' ? 'alert' : 'status'}
      style={{ flexWrap: 'wrap' }}
    >
      <span style={{ flex: '1 1 200px', minWidth: 0 }}>{banner.text}</span>
      <div className="row" style={{ gap: 6 }}>
        {banner.showDiagnostics && onOpenDiagnostics && (
          <button
            type="button"
            className="btn-sm"
            aria-label="Open connection diagnostics"
            onClick={onOpenDiagnostics}
          >
            Why?
          </button>
        )}
        <button
          type="button"
          className="btn-sm"
          onClick={onDismiss}
          aria-label="Dismiss message"
        >
          ✕
        </button>
      </div>
    </div>
  );
}
