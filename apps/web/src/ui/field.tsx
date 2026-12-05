import { Checkbox as RadixCheckbox, Switch as RadixSwitch } from 'radix-ui';
import { Check, Minus } from 'lucide-react';
import {
  useId,
  type InputHTMLAttributes,
  type ReactNode,
  type Ref,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { cn } from './button.tsx';

/** Controls fill their container unless the caller gives them a width (`w-28`, `w-auto`). */
const control = (className: string | undefined, size: string) =>
  cn(className && /(^|\s)w-/.test(className) ? null : 'w-full', CONTROL, size, className);

const CONTROL =
  'min-w-0 rounded-lg border border-line-strong bg-surface px-3 text-sm text-ink placeholder:text-faint transition-colors hover:border-muted focus:border-brand focus:outline-none focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:bg-paper disabled:text-faint aria-invalid:border-danger';

export function Input({
  className,
  ref,
  ...rest
}: InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }) {
  return <input ref={ref} className={control(className, 'h-10')} {...rest} />;
}

export function Textarea({
  className,
  ref,
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: Ref<HTMLTextAreaElement> }) {
  return (
    <textarea
      ref={ref}
      className={control(
        className,
        // A caller's own minimum height (a one-line composer) replaces the default.
        cn(className && /(^|\s)min-h-/.test(className) ? null : 'min-h-20', 'py-2 leading-relaxed'),
      )}
      {...rest}
    />
  );
}

/** A native select: dependable on phones and with screen readers. */
export function Select({
  className,
  ref,
  children,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement> & { ref?: Ref<HTMLSelectElement> }) {
  return (
    <select ref={ref} className={control(className, 'h-10 pr-8')} {...rest}>
      {children}
    </select>
  );
}

export interface FieldProps {
  label: ReactNode;
  /** Shown under the control. */
  hint?: ReactNode;
  error?: string | undefined;
  required?: boolean;
  className?: string;
  /** Render the control with the generated id and the description ids. */
  children: (control: {
    id: string;
    'aria-describedby': string | undefined;
    'aria-invalid': true | undefined;
  }) => ReactNode;
}

/** Label, control, hint and error, wired up for assistive technology. */
export function Field({ label, hint, error, required, className, children }: FieldProps) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <label htmlFor={id} className="text-sm font-medium text-ink">
        {label}
        {required ? (
          <span className="ml-0.5 text-danger" aria-hidden>
            *
          </span>
        ) : null}
      </label>
      {children({ id, 'aria-describedby': describedBy, 'aria-invalid': error ? true : undefined })}
      {hint ? (
        <p id={hintId} className="text-xs leading-relaxed text-muted">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className="text-xs text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function Checkbox({
  checked,
  onChange,
  label,
  disabled,
  className,
  id,
}: {
  checked: boolean | 'indeterminate';
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  disabled?: boolean;
  className?: string;
  id?: string;
}) {
  const generated = useId();
  const inputId = id ?? generated;
  const box = (
    <RadixCheckbox.Root
      id={inputId}
      checked={checked}
      disabled={disabled}
      onCheckedChange={(v) => onChange(v === true)}
      className="flex size-4.5 shrink-0 items-center justify-center rounded border border-line-strong bg-surface text-on-brand data-[state=checked]:border-brand data-[state=checked]:bg-brand data-[state=indeterminate]:border-brand data-[state=indeterminate]:bg-brand disabled:opacity-50"
    >
      <RadixCheckbox.Indicator>
        {checked === 'indeterminate' ? (
          <Minus className="size-3.5" />
        ) : (
          <Check className="size-3.5" />
        )}
      </RadixCheckbox.Indicator>
    </RadixCheckbox.Root>
  );
  if (!label) return box;
  return (
    <span className={cn('inline-flex items-center gap-2', className)}>
      {box}
      <label htmlFor={inputId} className="text-sm text-ink select-none">
        {label}
      </label>
    </span>
  );
}

/** A checkbox for table rows, labelled for screen readers only. */
export function RowCheckbox(props: {
  checked: boolean | 'indeterminate';
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <RadixCheckbox.Root
      checked={props.checked}
      disabled={props.disabled}
      onCheckedChange={(v) => props.onChange(v === true)}
      aria-label={props.label}
      className="flex size-4.5 shrink-0 items-center justify-center rounded border border-line-strong bg-surface text-on-brand data-[state=checked]:border-brand data-[state=checked]:bg-brand data-[state=indeterminate]:border-brand data-[state=indeterminate]:bg-brand disabled:opacity-40"
    >
      <RadixCheckbox.Indicator>
        {props.checked === 'indeterminate' ? (
          <Minus className="size-3.5" />
        ) : (
          <Check className="size-3.5" />
        )}
      </RadixCheckbox.Indicator>
    </RadixCheckbox.Root>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  description,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <label htmlFor={id} className="text-sm font-medium text-ink">
          {label}
        </label>
        {description ? (
          <p className="mt-0.5 text-xs leading-relaxed text-muted">{description}</p>
        ) : null}
      </div>
      <RadixSwitch.Root
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        className="relative h-6 w-11 shrink-0 rounded-full bg-line-strong transition-colors data-[state=checked]:bg-brand disabled:opacity-50"
      >
        <RadixSwitch.Thumb className="block size-5 translate-x-0.5 rounded-full bg-white shadow transition-transform data-[state=checked]:translate-x-5.5 data-[state=checked]:bg-on-brand" />
      </RadixSwitch.Root>
    </div>
  );
}

/** Two to four mutually exclusive options shown as a segmented control. */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
  size = 'md',
}: {
  value: T;
  onChange: (value: T) => void;
  options: readonly { value: T; label: ReactNode }[];
  label: string;
  size?: 'sm' | 'md';
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-flex max-w-full flex-wrap rounded-lg border border-line-strong bg-surface p-0.5"
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            'rounded-md px-3 font-medium transition-colors',
            size === 'sm' ? 'h-7 text-xs' : 'h-8 text-sm',
            value === o.value
              ? 'bg-brand text-on-brand'
              : 'text-muted hover:bg-pale hover:text-ink',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
