import { normalizeColor } from '../../engine/helpers';
import { PLAYER_COLORS } from '../../engine/types';

interface ColorSwatchPickerProps {
  selected: string;
  onChange: (color: string) => void;
  ariaPrefix?: string;
  disabledColors?: readonly string[];
  disabledOwners?: Record<string, string>;
}

export function ColorSwatchPicker({
  selected,
  onChange,
  ariaPrefix = 'Color',
  disabledColors = [],
  disabledOwners = {},
}: ColorSwatchPickerProps) {
  const selectedNorm = normalizeColor(selected);
  const disabledSet = new Set(disabledColors.map(normalizeColor));

  return (
    <div className="color-swatches">
      {PLAYER_COLORS.map((c) => {
        const norm = normalizeColor(c);
        const isSelected = selectedNorm === norm;
        const isTaken = !isSelected && disabledSet.has(norm);
        const owner = disabledOwners[norm] ?? disabledOwners[c];
        const label = isTaken
          ? `${ariaPrefix} ${c} (taken by ${owner ?? 'another player'})`
          : `${ariaPrefix} ${c}`;
        return (
          <button
            key={c}
            type="button"
            className={`swatch ${isSelected ? 'selected' : ''} ${isTaken ? 'taken' : ''}`}
            style={{ background: c }}
            disabled={isTaken}
            onClick={() => onChange(c)}
            aria-label={label}
            aria-pressed={isSelected}
            title={isTaken ? `Taken by ${owner ?? 'another player'}` : c}
          />
        );
      })}
    </div>
  );
}
