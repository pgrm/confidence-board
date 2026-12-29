import { MODE_CHOICES, type RoundMode } from '../../engine/types';

interface ModeChoiceGridProps {
  mode: Exclude<RoundMode, 'number_line'>;
  selected: string;
  onSelect: (value: string) => void;
}

export function ModeChoiceGrid({ mode, selected, onSelect }: ModeChoiceGridProps) {
  return (
    <div className={mode === 'multiple_choice' ? 'grid-4' : 'grid-2'}>
      {MODE_CHOICES[mode].map((opt) => (
        <button
          key={opt.value}
          type="button"
          className={`choice-btn ${selected === opt.value ? 'selected' : ''}`}
          aria-pressed={selected === opt.value}
          onClick={() => onSelect(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
