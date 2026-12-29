import type { Banner } from '../../session/deps';

interface AlertBannerProps {
  banner: Banner | null;
  onDismiss: () => void;
}

export function AlertBanner({ banner, onDismiss }: AlertBannerProps) {
  if (!banner) return null;
  return (
    <div className={`alert alert-${banner.kind} row-between`} role="status">
      <span>{banner.text}</span>
      <button
        type="button"
        className="btn-sm"
        style={{ minHeight: 28, padding: '2px 8px' }}
        onClick={onDismiss}
        aria-label="Dismiss message"
      >
        ✕
      </button>
    </div>
  );
}
