import { useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from './button.tsx';
import { Input } from './field.tsx';

/**
 * A text box with suggestions under it (the ARIA combobox pattern). The caller owns the
 * typed text and the open state, and fetches `options` for them; choosing one calls
 * `onChoose`, clears the text and closes the list.
 */
export function Combobox<T>({
  open,
  onOpenChange,
  text,
  onTextChange,
  options,
  loaded,
  stale = false,
  onChoose,
  optionKey,
  renderOption,
  emptyLabel,
  listLabel,
  placeholder,
  id,
  invalid,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  text: string;
  onTextChange: (text: string) => void;
  options: readonly T[];
  /** Some suggestions have arrived. */
  loaded: boolean;
  /** The suggestions shown are for earlier text: shown dimmed, and Enter does not pick one. */
  stale?: boolean;
  onChoose: (option: T) => void;
  optionKey: (option: T) => string;
  renderOption: (option: T) => ReactNode;
  emptyLabel: string;
  listLabel: string;
  placeholder?: string;
  id?: string;
  invalid?: boolean;
}) {
  const listId = useId();
  const [active, setActive] = useState(0);
  const expanded = open && loaded;
  const current = Math.min(active, options.length - 1);

  const choose = (option: T) => {
    onChoose(option);
    onTextChange('');
    onOpenChange(false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      onOpenChange(true);
      setActive((i) => Math.min(i + 1, Math.max(options.length - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      const option = options[current];
      if (expanded && option) {
        // Never pick a suggestion for text the user has since changed.
        e.preventDefault();
        if (!stale) choose(option);
      }
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      onOpenChange(false);
    }
  };

  return (
    <div className="relative">
      <Input
        id={id}
        role="combobox"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={expanded && options[current] ? `${listId}-${current}` : undefined}
        aria-invalid={invalid || undefined}
        autoComplete="off"
        value={text}
        placeholder={placeholder}
        onChange={(e) => {
          onTextChange(e.target.value);
          onOpenChange(true);
          setActive(0);
        }}
        onFocus={() => onOpenChange(true)}
        onBlur={() => onOpenChange(false)}
        onKeyDown={onKeyDown}
      />
      <ul
        id={listId}
        role="listbox"
        aria-label={listLabel}
        aria-busy={stale || undefined}
        hidden={!expanded}
        className={cn(
          'absolute top-full right-0 left-0 z-30 mt-1 max-h-72 min-w-64 overflow-auto rounded-lg border border-line bg-surface py-1 shadow-lg transition-opacity',
          stale && 'opacity-60',
        )}
      >
        {options.length === 0 ? (
          <li role="presentation" className="px-3 py-2 text-sm text-muted">
            {emptyLabel}
          </li>
        ) : (
          options.map((option, i) => (
            <li
              key={optionKey(option)}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === current}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(option)}
              className={cn(
                'flex cursor-pointer items-baseline gap-2 px-3 py-2 text-sm',
                i === current && 'bg-pale',
              )}
            >
              {renderOption(option)}
            </li>
          ))
        )}
      </ul>
    </div>
  );
}
