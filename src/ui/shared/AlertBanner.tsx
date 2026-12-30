import type { Banner } from '../../session/deps';

interface AlertBannerProps {
  banner: Banner | null;
  onDismiss: () => void;
}

export function AlertBanner({ banner, onDismiss }: AlertBannerProps) {
  if (!banner) return null;
  return (
    <div
      className={`alert alert-${banner.kind} row-between`}
      role={banner.kind === 'error' ? 'alert' : 'status'}
    >
      <span>{banner.text}</span>
      <button
        type="button"
        className="btn-sm"
        onClick={onDismiss}
        aria-label="Dismiss message"
      >
        ✕
      </button>
    </div>
  );
}
