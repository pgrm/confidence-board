import { useEffect, useState } from 'react';
import { normalizeColor, pickUniqueColor } from '../../engine/helpers';
import { ColorSwatchPicker } from '../shared/ColorSwatchPicker';

interface AddLocalSeatFormProps {
  placeholder?: string;
  label?: string;
  takenColors?: readonly string[];
  takenOwners?: Record<string, string>;
  onAdd: (name: string, color: string) => boolean;
}

export function AddLocalSeatForm({
  placeholder = 'Player name',
  label,
  takenColors = [],
  takenOwners = {},
  onAdd,
}: AddLocalSeatFormProps) {
  const [name, setName] = useState('');
  const [color, setColor] = useState<string>(() =>
    pickUniqueColor(new Set(takenColors.map(normalizeColor))),
  );

  useEffect(() => {
    const used = new Set(takenColors.map(normalizeColor));
    if (used.has(normalizeColor(color))) {
      setColor(pickUniqueColor(used));
    }
  }, [takenColors, color]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    if (onAdd(name, color)) {
      setName('');
      const nextUsed = new Set([...takenColors, color].map(normalizeColor));
      setColor(pickUniqueColor(nextUsed));
    }
  };

  return (
    <form onSubmit={handleSubmit} className="stack">
      {label && (
        <span className="tiny" style={{ fontWeight: 700 }}>
          {label}
        </span>
      )}
      <div className="row">
        <input
          type="text"
          maxLength={32}
          placeholder={placeholder}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button type="submit" style={{ whiteSpace: 'nowrap' }}>
          + Add
        </button>
      </div>
      <span className="tiny" style={{ fontWeight: 600 }}>Color</span>
      <ColorSwatchPicker
        selected={color}
        onChange={setColor}
        ariaPrefix="New seat color"
        disabledColors={takenColors}
        disabledOwners={takenOwners}
      />
    </form>
  );
}
