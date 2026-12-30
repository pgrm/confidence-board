import { useState } from 'react';
import { PLAYER_COLORS } from '../../engine/types';
import { ColorSwatchPicker } from '../shared/ColorSwatchPicker';

interface AddLocalSeatFormProps {
  placeholder?: string;
  label?: string;
  defaultColorIndex?: number;
  onAdd: (name: string, color: string) => boolean;
}

export function AddLocalSeatForm({
  placeholder = 'Player name',
  label,
  defaultColorIndex = 1,
  onAdd,
}: AddLocalSeatFormProps) {
  const [name, setName] = useState('');
  const [color, setColor] = useState<string>(
    PLAYER_COLORS[defaultColorIndex % PLAYER_COLORS.length]!,
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    if (onAdd(name, color)) {
      setName('');
      const idx = PLAYER_COLORS.indexOf(color as (typeof PLAYER_COLORS)[number]);
      setColor(PLAYER_COLORS[(idx + 1) % PLAYER_COLORS.length]!);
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
      <ColorSwatchPicker selected={color} onChange={setColor} ariaPrefix="New seat color" />
    </form>
  );
}
