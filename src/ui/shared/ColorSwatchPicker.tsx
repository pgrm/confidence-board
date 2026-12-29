import { PLAYER_COLORS } from '../../engine/types';

interface ColorSwatchPickerProps {
  selected: string;
  onChange: (color: string) => void;
  ariaPrefix?: string;
}

export function ColorSwatchPicker({
  selected,
  onChange,
  ariaPrefix = 'Color',
}: ColorSwatchPickerProps) {
  return (
    <div className="color-swatches">
      {PLAYER_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          className={`swatch ${selected === c ? 'selected' : ''}`}
          style={{ background: c }}
          onClick={() => onChange(c)}
          aria-label={`${ariaPrefix} ${c}`}
          aria-pressed={selected === c}
        />
      ))}
    </div>
  );
}
