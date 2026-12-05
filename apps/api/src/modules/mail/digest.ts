import { catalogs, interpolate, renderNotification, WEB_PATHS, type Locale } from '@rooms/shared';
import type {
  NotificationItem,
  NotificationPayload,
  NotificationType,
} from '@rooms/shared/contracts';

export interface DigestNotification {
  type: NotificationType;
  payload: NotificationPayload;
}

export interface ComposedMail {
  subject: string;
  text: string;
  html: string;
}

const MAX_SESSIONS = 20;

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );

const byTime = (a: NotificationItem, b: NotificationItem) =>
  a.day < b.day ? -1 : a.day > b.day ? 1 : a.start - b.start;

/**
 * Notifications of the same type with the same reason, note and end time read as one
 * section ("3 new requests to review"), in order of first appearance.
 */
function sections(list: readonly DigestNotification[]): DigestNotification[] {
  const merged = new Map<string, DigestNotification>();
  for (const n of list) {
    const p = n.payload;
    const key = JSON.stringify([n.type, p.reason, p.note, p.until]);
    const current = merged.get(key);
    if (current) {
      current.payload.count += p.count;
      current.payload.items.push(...p.items);
    } else {
      merged.set(key, { type: n.type, payload: { ...p, items: [...p.items] } });
    }
  }
  const result = [...merged.values()];
  for (const s of result) s.payload.items = s.payload.items.sort(byTime).slice(0, MAX_SESSIONS);
  return result;
}

interface Layout {
  locale: Locale;
  subject: string;
  greeting: string;
  intro: string;
  blocks: { title: string; lines: string[]; sessions: string[]; more: string | null }[];
  links: { label: string; url: string }[];
  footer: string;
}

function toText(l: Layout): string {
  const out = [l.greeting, '', l.intro];
  for (const b of l.blocks) {
    out.push('', `■ ${b.title}`);
    for (const line of b.lines) out.push(line.replace(/\n/g, '\n  '));
    for (const s of b.sessions) out.push(`  · ${s}`);
    if (b.more) out.push(`  ${b.more}`);
  }
  out.push('');
  const colon = l.locale === 'en' ? ': ' : '：';
  for (const link of l.links) out.push(`${link.label}${colon}${link.url}`);
  if (l.footer) out.push('', '-- ', l.footer);
  return `${out.join('\n')}\n`;
}

function toHtml(l: Layout): string {
  const e = escapeHtml;
  const para = (s: string, style = '') =>
    `<p style="margin:0 0 8px;${style}">${e(s).replace(/\n/g, '<br>')}</p>`;
  const blocks = l.blocks
    .map(
      (b) =>
        `<div style="border-top:1px solid #e7e5e4;padding:12px 0 4px;">` +
        `<h2 style="margin:0 0 6px;font-size:16px;">${e(b.title)}</h2>` +
        b.lines.map((line) => para(line)).join('') +
        (b.sessions.length > 0
          ? `<ul style="margin:0 0 8px;padding-left:20px;">${b.sessions
              .map((s) => `<li style="margin:2px 0;">${e(s)}</li>`)
              .join('')}</ul>`
          : '') +
        (b.more ? para(b.more, 'color:#57534e;') : '') +
        `</div>`,
    )
    .join('');
  const [primary, ...others] = l.links;
  const button = primary
    ? `<p style="margin:16px 0;"><a href="${e(primary.url)}" style="display:inline-block;` +
      `padding:8px 16px;background:#660874;color:#ffffff;text-decoration:none;` +
      `border-radius:6px;">${e(primary.label)}</a></p>`
    : '';
  const more = others
    .map((link) => `<a href="${e(link.url)}" style="color:#660874;">${e(link.label)}</a>`)
    .join(' · ');
  return (
    `<!doctype html><html lang="${l.locale}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width"><title>${e(l.subject)}</title></head>` +
    `<body style="margin:0;padding:24px 12px;background:#f5f5f4;color:#1c1917;` +
    `font-family:-apple-system,'PingFang SC','Microsoft YaHei','Segoe UI',sans-serif;` +
    `font-size:14px;line-height:1.6;">` +
    `<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:8px;padding:24px;">` +
    para(l.greeting) +
    para(l.intro) +
    blocks +
    button +
    (more || l.footer
      ? `<p style="margin:16px 0 0;font-size:12px;color:#78716c;">` +
        [more, e(l.footer)].filter(Boolean).join('<br>') +
        `</p>`
      : '') +
    `</div></body></html>`
  );
}

/** A digest of someone's notifications, in their language, as plain text and HTML. */
export function composeDigest(input: {
  name: string;
  locale: Locale;
  tz: string;
  baseUrl: string;
  notifications: readonly DigestNotification[];
}): ComposedMail {
  const m = catalogs[input.locale].email;
  const blocks = sections(input.notifications).map((n) => {
    const r = renderNotification(n.type, n.payload, input.locale, input.tz);
    const lines = [r.body];
    if (r.reason) lines.push(interpolate(m.reason, { reason: r.reason }));
    if (r.note) lines.push(interpolate(m.note, { note: r.note }));
    return {
      title: r.title,
      lines,
      sessions: r.sessions,
      more: r.more > 0 ? interpolate(m.more, { count: r.more }) : null,
    };
  });
  const first = blocks[0];
  const subject =
    blocks.length === 1 && first
      ? interpolate(m.subjectOne, { title: first.title })
      : interpolate(m.subjectMany, { count: blocks.length });
  const layout: Layout = {
    locale: input.locale,
    subject,
    greeting: interpolate(m.greeting, { name: input.name }),
    intro: m.intro,
    blocks,
    links: [
      { label: m.open, url: `${input.baseUrl}${WEB_PATHS.notifications}` },
      { label: m.manage, url: `${input.baseUrl}${WEB_PATHS.settings}` },
    ],
    footer: m.footer,
  };
  return { subject, text: toText(layout), html: toHtml(layout) };
}

/** The administrator's "send a test e-mail" message. */
export function composeTestMail(input: {
  locale: Locale;
  senderName: string;
  baseUrl: string;
}): ComposedMail {
  const m = catalogs[input.locale].email;
  const layout: Layout = {
    locale: input.locale,
    subject: m.testSubject,
    greeting: m.testBody,
    intro: interpolate(m.testBy, { name: input.senderName }),
    blocks: [],
    links: [{ label: m.open, url: `${input.baseUrl}${WEB_PATHS.home}` }],
    footer: '',
  };
  return { subject: m.testSubject, text: toText(layout), html: toHtml(layout) };
}
