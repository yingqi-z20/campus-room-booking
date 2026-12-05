import { Check } from 'lucide-react';
import { DropdownMenu, Tabs as RadixTabs } from 'radix-ui';
import type { ReactNode } from 'react';
import { NavLink } from 'react-router';
import { cn } from './button.tsx';

export function Menu({
  trigger,
  children,
  align = 'end',
}: {
  trigger: ReactNode;
  children: ReactNode;
  align?: 'start' | 'end';
}) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align={align}
          sideOffset={6}
          className="z-50 min-w-44 rounded-lg border border-line bg-surface p-1 shadow-lg"
        >
          {children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

const ITEM =
  'flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-2 text-sm outline-none select-none data-disabled:cursor-not-allowed data-disabled:opacity-50 data-highlighted:bg-pale';

export function MenuItem({
  onSelect,
  icon,
  children,
  danger,
  disabled,
}: {
  onSelect: () => void;
  icon?: ReactNode;
  children: ReactNode;
  danger?: boolean;
  disabled?: boolean;
}) {
  return (
    <DropdownMenu.Item
      disabled={disabled}
      onSelect={onSelect}
      className={cn(ITEM, danger ? 'text-danger' : 'text-ink')}
    >
      {icon}
      {children}
    </DropdownMenu.Item>
  );
}

/** Options of which exactly one is in effect; screen readers hear which one. */
export function MenuRadioGroup<T extends string>({
  value,
  onChange,
  children,
}: {
  value: T;
  onChange: (value: T) => void;
  children: ReactNode;
}) {
  return (
    <DropdownMenu.RadioGroup value={value} onValueChange={(v) => onChange(v as T)}>
      {children}
    </DropdownMenu.RadioGroup>
  );
}

export function MenuRadioItem({
  value,
  icon,
  children,
}: {
  value: string;
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <DropdownMenu.RadioItem
      value={value}
      className={cn(
        ITEM,
        'text-ink data-[state=checked]:font-semibold data-[state=checked]:text-brand',
      )}
    >
      {icon}
      {children}
      <DropdownMenu.ItemIndicator className="ml-auto pl-3">
        <Check className="size-4" aria-hidden />
      </DropdownMenu.ItemIndicator>
    </DropdownMenu.RadioItem>
  );
}

export const MenuLabel = ({ children }: { children: ReactNode }) => (
  <DropdownMenu.Label className="px-2.5 py-1.5 text-xs text-muted">{children}</DropdownMenu.Label>
);
export const MenuSeparator = () => <DropdownMenu.Separator className="my-1 h-px bg-line" />;

/** In-page tabs (content switches without navigation). */
export function Tabs<T extends string>({
  value,
  onChange,
  items,
  label,
  children,
}: {
  value: T;
  onChange: (value: T) => void;
  items: readonly { value: T; label: ReactNode; count?: number }[];
  label: string;
  children?: ReactNode;
}) {
  return (
    <RadixTabs.Root value={value} onValueChange={(v) => onChange(v as T)}>
      <RadixTabs.List
        aria-label={label}
        className="flex gap-1 overflow-x-auto border-b border-line [scrollbar-width:none]"
      >
        {items.map((item) => (
          <RadixTabs.Trigger
            key={item.value}
            value={item.value}
            className="-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 border-transparent px-3 py-2.5 text-sm font-medium text-muted hover:text-ink data-[state=active]:border-brand data-[state=active]:text-brand"
          >
            {item.label}
            {item.count !== undefined ? (
              <span className="rounded-full bg-pale px-1.5 text-xs text-muted">{item.count}</span>
            ) : null}
          </RadixTabs.Trigger>
        ))}
      </RadixTabs.List>
      {children}
    </RadixTabs.Root>
  );
}

export const TabPanel = ({ value, children }: { value: string; children: ReactNode }) => (
  <RadixTabs.Content value={value} className="pt-4 focus:outline-none">
    {children}
  </RadixTabs.Content>
);

/** Tabs that are routes (shareable URLs). */
export function NavTabs({
  items,
  label,
}: {
  items: readonly { to: string; label: ReactNode; end?: boolean }[];
  label: string;
}) {
  return (
    <nav
      aria-label={label}
      className="flex gap-1 overflow-x-auto border-b border-line [scrollbar-width:none]"
    >
      {items.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          end={item.end}
          className={({ isActive }) =>
            cn(
              '-mb-px shrink-0 border-b-2 px-3 py-2.5 text-sm font-medium',
              isActive ? 'border-brand text-brand' : 'border-transparent text-muted hover:text-ink',
            )
          }
        >
          {item.label}
        </NavLink>
      ))}
    </nav>
  );
}
