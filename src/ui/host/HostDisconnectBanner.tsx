import type { DisconnectedDeviceInfo } from '../../session/hostController';

interface HostDisconnectBannerProps {
  disconnectedDevices: DisconnectedDeviceInfo[];
  onReconnect: (device: DisconnectedDeviceInfo) => void;
  onSwitchToQr: (deviceId: string) => void;
  onScanQr: () => void;
}

export function HostDisconnectBanner({
  disconnectedDevices,
  onReconnect,
  onSwitchToQr,
  onScanQr,
}: HostDisconnectBannerProps) {
  if (disconnectedDevices.length === 0) return null;

  const single = disconnectedDevices.length === 1 ? disconnectedDevices[0]! : null;
  const label = disconnectedDevices.map((d) => d.names).join(', ');

  return (
    <div className="card" role="alert" style={{ borderColor: 'var(--danger)' }}>
      <div className="row-between" style={{ flexWrap: 'wrap' }}>
        <span className="pill pill-danger">
          {disconnectedDevices.length} Phone{disconnectedDevices.length === 1 ? '' : 's'} Disconnected
        </span>
      </div>
      <p className="muted">
        <strong>{label}</strong> lost Live Wi-Fi (often from phone screen lock or a Wi-Fi blip).
        Reconnect in 2 quick scans or switch them to Offline QR:
      </p>
      <div className="row-wrap">
        <button
          type="button"
          className="btn-sm btn-primary"
          onClick={() => onReconnect(single ?? disconnectedDevices[0]!)}
        >
          Reconnect {single ? single.names : 'Wi-Fi'}
        </button>
        {single && (
          <button
            type="button"
            className="btn-sm"
            onClick={() => onSwitchToQr(single.deviceId)}
          >
            Switch to Offline QR
          </button>
        )}
        <button type="button" className="btn-sm" onClick={onScanQr}>
          📷 Scan Player QR
        </button>
      </div>
    </div>
  );
}
