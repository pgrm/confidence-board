import { useState } from 'react';
import { ColorSwatchPicker } from './ColorSwatchPicker';

interface PlayerProfileEditorProps {
  initialName: string;
  initialColor: string;
  disabledColors?: readonly string[];
  disabledOwners?: Record<string, string>;
  onSave: (patch: { name: string; color: string }) => string | null;
  onCancel: () => void;
  title?: string;
}

export function PlayerProfileEditor({
  initialName,
  initialColor,
  disabledColors = [],
  disabledOwners = {},
  onSave,
  onCancel,
  title,
}: PlayerProfileEditorProps) {
  const [name, setName] = useState(initialName);
  const [color, setColor] = useState(initialColor);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Player name cannot be empty.');
      return;
    }
    const err = onSave({ name: trimmed, color });
    if (err) {
      setError(err);
    } else {
      setError(null);
      onCancel();
    }
  };

  return (
    <form onSubmit={handleSubmit} className="card-subtle stack">
      {title && <span className="tiny" style={{ fontWeight: 700 }}>{title}</span>}
      <label className="field">
        Player name
        <input
          type="text"
          maxLength={32}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            if (error) setError(null);
          }}
        />
      </label>
      <span className="tiny" style={{ fontWeight: 600 }}>Color</span>
      <ColorSwatchPicker
        selected={color}
        onChange={(c) => {
          setColor(c);
          if (error) setError(null);
        }}
        ariaPrefix="Edit color"
        disabledColors={disabledColors}
        disabledOwners={disabledOwners}
      />
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}
      <div className="grid-2">
        <button type="button" className="btn-sm" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="btn-sm btn-primary">
          Save
        </button>
      </div>
    </form>
  );
}
