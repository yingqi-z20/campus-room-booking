import type { RoomSummary } from '@rooms/shared/contracts';
import { Star } from 'lucide-react';
import { useId } from 'react';
import { useFormat } from '../i18n/format.ts';
import { useI18n } from '../i18n/index.ts';
import { cn } from './button.tsx';

/** Read-only stars, e.g. ★★★★☆ for 4. */
export function Stars({
  value,
  label,
  size = 'sm',
}: {
  value: number;
  label: string;
  size?: 'sm' | 'md';
}) {
  const px = size === 'sm' ? 'size-3.5' : 'size-5';
  return (
    <span className="inline-flex items-center gap-0.5" role="img" aria-label={label}>
      {[1, 2, 3, 4, 5].map((n) => (
        <Star
          key={n}
          aria-hidden
          className={cn(px, n <= Math.round(value) ? 'fill-warm text-warm' : 'text-line-strong')}
        />
      ))}
    </span>
  );
}

/** Choose 1–5 stars (radio buttons, so arrow keys work). */
export function StarInput({
  value,
  onChange,
  label,
  optionLabel,
}: {
  value: number;
  onChange: (value: number) => void;
  label: string;
  optionLabel: (n: number) => string;
}) {
  const name = useId();
  return (
    <fieldset className="flex items-center gap-1">
      <legend className="sr-only">{label}</legend>
      {[1, 2, 3, 4, 5].map((n) => (
        <label
          key={n}
          className="cursor-pointer rounded p-0.5 focus-within:outline-2 focus-within:outline-focus"
        >
          <input
            type="radio"
            name={name}
            value={n}
            checked={value === n}
            onChange={() => onChange(n)}
            className="sr-only"
            aria-label={optionLabel(n)}
          />
          <Star
            aria-hidden
            className={cn(
              'size-7 transition-colors',
              n <= value ? 'fill-warm text-warm' : 'text-line-strong hover:text-warm',
            )}
          />
        </label>
      ))}
    </fieldset>
  );
}

export function Rating({ rating }: { rating: RoomSummary['rating'] }) {
  const { t } = useI18n();
  const format = useFormat();
  if (rating.average === null || rating.count === 0) {
    return <span className="shrink-0 pt-0.5 text-xs text-faint">{t('rooms.card.noRating')}</span>;
  }
  const score = format.number(Math.round(rating.average * 10) / 10);
  return (
    <span className="flex shrink-0 items-center gap-1 text-sm text-ink">
      <Star className="size-4 fill-warm text-warm" aria-hidden />
      <span className="sr-only">{t('rooms.card.rating', { score, count: rating.count })}</span>
      <span className="tabular-nums" aria-hidden>
        {score}
        <span className="ml-0.5 text-xs text-muted">({rating.count})</span>
      </span>
    </span>
  );
}
