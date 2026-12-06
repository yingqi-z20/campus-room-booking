import { LOCALES } from '@rooms/shared';
import { Bell, Globe, LogOut, Monitor, Moon, Settings, Sun, UserRound } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { useUnreadCount } from '../features/notifications/api.ts';
import { useFormat } from '../i18n/format.ts';
import { useI18n } from '../i18n/index.ts';
import { Button, cn } from '../ui/button.tsx';
import { setThemeChoice, THEME_CHOICES, useTheme, type ThemeChoice } from '../lib/theme.ts';
import {
  Menu,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
} from '../ui/menu.tsx';
import { useChangeLocale, useSignOut } from './account.ts';
import { serverNowMs, useCapabilities, useSite, useUser } from './session.tsx';

export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} aria-hidden>
      <rect width="48" height="48" rx="12" fill="#660874" />
      <path
        d="M10 34V13l13-5v26l-6 3V17l-2 1v14zm16-22 12 4v17l-12 5v-7l6-2V20l-6-2z"
        fill="#ffffff"
      />
    </svg>
  );
}

function Brand() {
  const { t } = useI18n();
  return (
    <Link to="/" className="flex min-w-0 items-center gap-2 rounded-md text-ink md:shrink-0">
      <Logo className="size-8 shrink-0" />
      <span className="text-base leading-tight font-semibold tracking-tight text-balance">
        {t('common.shell.footer')}
      </span>
    </Link>
  );
}

/** `section`: more path prefixes that belong to this item (a room page belongs to the directory). */
function NavItem({
  to,
  end,
  section,
  children,
}: {
  to: string;
  end?: boolean;
  section?: readonly string[];
  children: string;
}) {
  const { pathname } = useLocation();
  const inSection = section?.some((prefix) => pathname.startsWith(prefix)) ?? false;
  return (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        cn(
          'shrink-0 rounded-full px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-colors',
          isActive || inSection
            ? 'bg-pale text-brand'
            : 'text-muted hover:bg-pale/60 hover:text-ink',
        )
      }
    >
      {children}
    </NavLink>
  );
}

function MainNav({ className }: { className?: string }) {
  const { t } = useI18n();
  const site = useSite();
  const caps = useCapabilities();
  return (
    <nav aria-label={t('common.shell.menu')} className={cn('flex items-center gap-1', className)}>
      <NavItem to="/" end section={['/room/']}>
        {t('common.shell.home')}
      </NavItem>
      <NavItem to="/book">{t('common.shell.book')}</NavItem>
      <NavItem to="/me/bookings">{t('common.shell.mine')}</NavItem>
      {site.assistant ? <NavItem to="/assistant">{t('common.shell.assistant')}</NavItem> : null}
      {caps.manager ? <NavItem to="/admin">{t('common.shell.admin')}</NavItem> : null}
    </nav>
  );
}

function LanguageMenu() {
  const { t, locale } = useI18n();
  const changeLocale = useChangeLocale();
  return (
    <Menu
      trigger={
        <Button
          variant="quiet"
          size="sm"
          aria-label={t('common.language.label')}
          icon={<Globe className="size-4" aria-hidden />}
        >
          <span className="hidden sm:inline">{t(`common.language.${locale}`)}</span>
        </Button>
      }
    >
      {LOCALES.map((l) => (
        <MenuItem key={l} onSelect={() => changeLocale(l)}>
          <span lang={l} className={cn(l === locale && 'font-semibold text-brand')}>
            {t(`common.language.${l}`)}
          </span>
        </MenuItem>
      ))}
    </Menu>
  );
}

const THEME_ICONS = { system: Monitor, light: Sun, dark: Moon } as const;

/** Light, dark or the system's setting; also on the sign-in page. */
export function ThemeMenu() {
  const { t } = useI18n();
  const { choice } = useTheme();
  const Icon = THEME_ICONS[choice];
  const label = t('common.theme.current', { choice: t(`common.theme.${choice}`) });
  return (
    <Menu
      trigger={
        <Button
          variant="quiet"
          size="sm"
          className="w-8 px-0"
          aria-label={label}
          title={label}
          icon={<Icon className="size-4" aria-hidden />}
        />
      }
    >
      <MenuLabel>{t('common.theme.label')}</MenuLabel>
      <MenuRadioGroup<ThemeChoice> value={choice} onChange={setThemeChoice}>
        {THEME_CHOICES.map((c) => {
          const ItemIcon = THEME_ICONS[c];
          return (
            <MenuRadioItem key={c} value={c} icon={<ItemIcon className="size-4" aria-hidden />}>
              {t(`common.theme.${c}`)}
            </MenuRadioItem>
          );
        })}
      </MenuRadioGroup>
    </Menu>
  );
}

function NotificationBell() {
  const { t } = useI18n();
  const unread = useUnreadCount().data ?? 0;
  const label =
    unread > 0
      ? `${t('common.shell.notifications')} · ${t('common.shell.unread', { count: unread })}`
      : t('common.shell.notifications');
  return (
    <NavLink
      to="/notifications"
      aria-label={label}
      title={label}
      className={({ isActive }) =>
        cn(
          'relative inline-flex size-8 items-center justify-center rounded-md transition-colors',
          isActive ? 'bg-pale text-brand' : 'text-muted hover:bg-pale hover:text-ink',
        )
      }
    >
      <Bell className="size-4.5" aria-hidden />
      {unread > 0 ? (
        <span className="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-brand px-1 text-center text-[10px] leading-4 font-semibold text-on-brand">
          {unread > 99 ? '99+' : unread}
        </span>
      ) : null}
    </NavLink>
  );
}

function UserMenu() {
  const { t } = useI18n();
  const user = useUser();
  const navigate = useNavigate();
  const signOut = useSignOut();
  if (!user) return null;
  return (
    <Menu
      trigger={
        <Button
          variant="quiet"
          size="sm"
          aria-label={t('common.shell.signedInAs', { name: user.name })}
          icon={<UserRound className="size-4" aria-hidden />}
        >
          <span className="hidden max-w-32 truncate lg:inline">{user.name}</span>
        </Button>
      }
    >
      <MenuLabel>
        {t('common.shell.signedInAs', { name: `${user.name} · ${user.username}` })}
      </MenuLabel>
      <MenuSeparator />
      <MenuItem
        icon={<Settings className="size-4" aria-hidden />}
        onSelect={() => void navigate('/settings')}
      >
        {t('common.shell.settings')}
      </MenuItem>
      <MenuItem
        icon={<LogOut className="size-4" aria-hidden />}
        onSelect={() => signOut.mutate()}
        disabled={signOut.isPending}
      >
        {t('common.shell.signOut')}
      </MenuItem>
    </Menu>
  );
}

function RestrictionBanner() {
  const { t } = useI18n();
  const format = useFormat();
  const until = useUser()?.restrictedUntil;
  if (!until || Date.parse(until) <= serverNowMs()) return null;
  return (
    <div
      role="status"
      className="border-b border-warm/40 bg-warm-soft px-4 py-2 text-center text-sm text-warm-ink"
    >
      {t('common.shell.restricted', { until: format.instant(until) })}
    </div>
  );
}

/** After client-side navigation: back to the top, focus on the content (keyboards, screen readers). */
function useFocusOnNavigate() {
  const { pathname } = useLocation();
  const previous = useRef(pathname);
  useEffect(() => {
    if (previous.current === pathname) return;
    previous.current = pathname;
    window.scrollTo({ top: 0 });
    document.getElementById('main')?.focus({ preventScroll: true });
  }, [pathname]);
}

export function AppShell() {
  const { t } = useI18n();
  const site = useSite();
  useFocusOnNavigate();
  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#main"
        className="sr-only z-50 rounded-md bg-brand px-3 py-2 text-on-brand focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        {t('common.shell.skip')}
      </a>
      <header className="no-print sticky top-0 z-30 border-b border-line bg-surface/95 backdrop-blur">
        <div className="mx-auto flex min-h-14 max-w-7xl items-center gap-3 px-4 py-1 sm:px-6">
          <Brand />
          <MainNav className="ml-4 hidden min-w-0 overflow-x-auto py-1 [scrollbar-width:none] md:flex" />
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <NotificationBell />
            <LanguageMenu />
            <ThemeMenu />
            <UserMenu />
          </div>
        </div>
        <MainNav className="overflow-x-auto border-t border-line px-3 py-1.5 [scrollbar-width:none] md:hidden" />
      </header>
      <RestrictionBanner />
      <main
        id="main"
        tabIndex={-1}
        className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 focus:outline-none sm:px-6"
      >
        <Outlet />
      </main>
      <footer className="no-print border-t border-line">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 px-4 py-4 text-xs text-muted sm:px-6">
          <span>{t('common.shell.footer')}</span>
          <span>{t('common.shell.campusTime', { tz: site.campusTz })}</span>
        </div>
      </footer>
    </div>
  );
}
