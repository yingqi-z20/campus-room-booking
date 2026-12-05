import { LoaderCircle } from 'lucide-react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router';

export const cn = (...parts: (string | false | null | undefined)[]) =>
  parts.filter(Boolean).join(' ');

export type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'quiet';
export type Size = 'sm' | 'md';

const VARIANTS: Record<Variant, string> = {
  primary: 'bg-brand text-on-brand hover:bg-brand-deep disabled:bg-brand/50',
  secondary:
    'border border-line-strong bg-surface text-ink hover:border-brand hover:bg-pale disabled:text-faint disabled:hover:border-line-strong disabled:hover:bg-surface',
  ghost: 'text-brand hover:bg-pale disabled:text-faint disabled:hover:bg-transparent',
  danger: 'bg-danger text-on-danger hover:bg-danger/90 disabled:bg-danger/50',
  quiet: 'text-muted hover:bg-pale hover:text-ink disabled:text-faint',
};
const SIZES: Record<Size, string> = {
  sm: 'h-8 gap-1.5 rounded-md px-2.5 text-sm',
  md: 'h-10 gap-2 rounded-lg px-4 text-sm',
};

export const buttonClass = (variant: Variant = 'secondary', size: Size = 'md', extra?: string) =>
  cn(
    'inline-flex shrink-0 items-center justify-center font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed',
    VARIANTS[variant],
    SIZES[size],
    extra,
  );

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  icon?: ReactNode;
}

export function Button({
  variant,
  size,
  loading = false,
  icon,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={buttonClass(variant, size, className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : icon}
      {children}
    </button>
  );
}

export function LinkButton({
  variant,
  size,
  icon,
  className,
  children,
  ...rest
}: LinkProps & { variant?: Variant; size?: Size; icon?: ReactNode }) {
  return (
    <Link className={buttonClass(variant, size, className)} {...rest}>
      {icon}
      {children}
    </Link>
  );
}

/** A square button with an icon and an accessible label (also shown as a tooltip). */
export function IconButton({
  label,
  icon,
  variant = 'quiet',
  className,
  ...rest
}: Omit<ButtonProps, 'children' | 'size'> & { label: string; icon: ReactNode }) {
  return (
    <Button
      variant={variant}
      size="sm"
      className={cn('w-8 px-0', className)}
      aria-label={label}
      title={label}
      icon={icon}
      {...rest}
    />
  );
}
