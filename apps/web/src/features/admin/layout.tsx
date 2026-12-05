import { NavLink, Outlet } from 'react-router';
import { useCapabilities } from '../../app/session.tsx';
import { useI18n } from '../../i18n/index.ts';
import { cn } from '../../ui/button.tsx';
import { ADMIN_PAGES } from './pages.ts';

const GROUPS = ['daily', 'spaces', 'people', 'insight', 'system'] as const;

export function AdminLayout() {
  const { t } = useI18n();
  const caps = useCapabilities();
  const pages = ADMIN_PAGES.filter((p) => caps[p.needs]);
  return (
    <div className="flex flex-col gap-5 lg:flex-row lg:gap-8">
      <nav
        aria-label={t('admin.nav.label')}
        className="no-print -mx-4 flex gap-1 overflow-x-auto px-4 pb-1 [scrollbar-width:none] sm:-mx-6 sm:px-6 lg:sticky lg:top-20 lg:mx-0 lg:w-48 lg:shrink-0 lg:flex-col lg:gap-5 lg:self-start lg:overflow-visible lg:px-0"
      >
        {GROUPS.map((group) => {
          const items = pages.filter((p) => p.group === group);
          if (items.length === 0) return null;
          return (
            <div key={group} className="contents lg:block">
              <p className="px-3 pb-1.5 text-xs font-medium text-faint max-lg:hidden">
                {t(`admin.nav.${group}`)}
              </p>
              <ul className="contents lg:flex lg:flex-col lg:gap-0.5">
                {items.map((p) => (
                  <li key={p.key} className="contents lg:block">
                    <NavLink
                      to={`/admin/${p.path}`}
                      className={({ isActive }) =>
                        cn(
                          'block shrink-0 rounded-full px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-colors lg:rounded-md',
                          isActive
                            ? 'bg-pale text-brand'
                            : 'text-muted hover:bg-pale/60 hover:text-ink',
                        )
                      }
                    >
                      {t(`admin.nav.${p.key}`)}
                    </NavLink>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </nav>
      <div className="min-w-0 flex-1">
        <Outlet />
      </div>
    </div>
  );
}
