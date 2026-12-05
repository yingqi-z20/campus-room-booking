import { PRESETS } from './users.ts';

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);

// The rooms palette (apps/web/src/styles.css), light and dark by the system setting.
const STYLE = `
  :root {
    color-scheme: light dark; font-family: Inter, 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif;
    --paper: #faf6fa; --surface: #ffffff; --ink: #281e29; --muted: #6b5c6d; --line: #e4dde5; --line-strong: #cabecc;
    --brand: #660874; --brand-deep: #4a0655; --on-brand: #ffffff;
    --warn: #f6ead9; --warn-line: #e8c9a0; --warn-ink: #6f461b;
    --error: #f7e3e1; --error-line: #e3b5b2; --error-ink: #9c3531;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --paper: #110d11; --surface: #1b151c; --ink: #ede7ee; --muted: #bbaebd; --line: #342c35; --line-strong: #504552;
      --brand: #d696e1; --brand-deep: #eabdf1; --on-brand: #220b26;
      --warn: #342410; --warn-line: #6b4a1f; --warn-ink: #f2ce9d;
      --error: #3d1d1b; --error-line: #6e3330; --error-ink: #eb827b;
    }
  }
  body { margin: 0; background: var(--paper); color: var(--ink); }
  main { max-width: 560px; margin: 40px auto; padding: 28px; background: var(--surface); border: 1px solid var(--line); border-radius: 14px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  p.sub { margin: 0 0 20px; color: var(--muted); font-size: 14px; }
  .warn { background: var(--warn); border: 1px solid var(--warn-line); color: var(--warn-ink); padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 18px; }
  .error { background: var(--error); border: 1px solid var(--error-line); color: var(--error-ink); padding: 10px 12px; border-radius: 8px; margin-bottom: 18px; }
  fieldset { border: 1px solid var(--line); border-radius: 10px; margin: 0 0 16px; padding: 12px 14px; }
  legend { font-weight: 600; font-size: 14px; padding: 0 6px; }
  label.choice { display: flex; gap: 10px; align-items: baseline; padding: 6px 0; cursor: pointer; }
  label.choice small { color: var(--muted); }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 8px; }
  .field { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: var(--muted); }
  input[type=text], input[type=password], input[type=email] { font: inherit; color: var(--ink); background: var(--surface); padding: 8px 10px; border: 1px solid var(--line-strong); border-radius: 8px; }
  input[type=radio] { accent-color: var(--brand); }
  button { font: inherit; background: var(--brand); color: var(--on-brand); border: 0; border-radius: 8px; padding: 10px 18px; cursor: pointer; }
  button:hover { background: var(--brand-deep); }
  a { color: var(--brand); }
`;

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export interface LoginValues {
  account?: string | undefined;
  username?: string | undefined;
  name?: string | undefined;
  department?: string | undefined;
  email?: string | undefined;
}

export interface LoginView {
  /** Form target (the authorization endpoint path). */
  action: string;
  /** Authorization request parameters carried through the form. */
  params: Record<string, string>;
  clientId: string;
  needPassphrase: boolean;
  emailDomain: string;
  error: string | null;
  values: LoginValues;
}

export function loginPage(v: LoginView): string {
  const account = v.values.account ?? PRESETS[0]?.username ?? 'custom';
  const hidden = Object.entries(v.params)
    .map(([k, value]) => `<input type="hidden" name="${esc(k)}" value="${esc(value)}">`)
    .join('\n');
  const presets = PRESETS.map(
    (p) =>
      `<label class="choice"><input type="radio" name="account" value="${esc(p.username)}"${
        account === p.username ? ' checked' : ''
      }> <span><strong>${esc(p.username)}</strong> · ${esc(p.name)} <small>${esc(p.note.zh)} / ${esc(
        p.note.en,
      )}${p.department ? ` · ${esc(p.department)}` : ''}</small></span></label>`,
  ).join('\n');
  const val = (s: string | undefined) => esc(s ?? '');
  return layout(
    '模拟统一身份认证 · Development sign-in',
    `<h1>模拟统一身份认证</h1>
<p class="sub">Development identity provider · client <code>${esc(v.clientId)}</code></p>
<div class="warn">仅用于开发与测试环境，任何人都可以选择任意身份登录。<br>For development and testing only: anyone can sign in as anyone.</div>
${v.error ? `<div class="error" role="alert">${esc(v.error)}</div>` : ''}
<form method="post" action="${esc(v.action)}">
${hidden}
${
  v.needPassphrase
    ? `<fieldset><legend>访问口令 · Passphrase</legend>
<input type="password" name="passphrase" autocomplete="current-password" required style="width:100%;box-sizing:border-box"></fieldset>`
    : ''
}
<fieldset><legend>选择账号 · Account</legend>
${presets}
<label class="choice"><input type="radio" name="account" value="custom"${
      account === 'custom' ? ' checked' : ''
    }> <span><strong>自定义 · Custom</strong></span></label>
<div class="grid">
<label class="field">用户名 Username<input type="text" name="username" value="${val(
      v.values.username,
    )}" pattern="[a-z0-9][a-z0-9._\\-]{0,31}" autocapitalize="off"></label>
<label class="field">姓名 Name<input type="text" name="name" value="${val(
      v.values.name,
    )}" maxlength="40"></label>
<label class="field">院系代码 Department code<input type="text" name="department" value="${val(
      v.values.department,
    )}" placeholder="cs"></label>
</div>
</fieldset>
<fieldset><legend>邮箱（可选）· E-mail (optional)</legend>
<input type="email" name="email" value="${val(v.values.email)}" placeholder="username@${esc(
      v.emailDomain,
    )}" style="width:100%;box-sizing:border-box">
</fieldset>
<button type="submit">登录 · Sign in</button>
</form>`,
  );
}

export function messagePage(
  title: string,
  message: string,
  link?: { href: string; label: string },
): string {
  return layout(
    title,
    `<h1>${esc(title)}</h1><p>${esc(message)}</p>${
      link ? `<p><a href="${esc(link.href)}">${esc(link.label)}</a></p>` : ''
    }`,
  );
}
