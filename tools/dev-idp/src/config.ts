export interface IdpClient {
  id: string;
  secret: string;
  redirectUris: string[];
}

export interface IdpConfig {
  host: string;
  port: number;
  /** Public issuer URL; may include a path prefix (e.g. https://example.edu/rooms-idp). */
  issuer: URL;
  client: IdpClient;
  /** When set, the login page requires this passphrase. */
  passphrase: string | null;
  /** Default e-mail domain for signed-in accounts (the login page can override the address). */
  emailDomain: string;
}

function required(env: NodeJS.ProcessEnv, key: string, fallback?: string): string {
  const value = env[key]?.trim() || fallback;
  if (!value) throw new Error(`${key} is required`);
  return value;
}

export function loadIdpConfig(env: NodeJS.ProcessEnv = process.env): IdpConfig {
  const port = Number(required(env, 'DEV_IDP_PORT', '3001'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DEV_IDP_PORT invalid');
  const issuer = new URL(required(env, 'DEV_IDP_ISSUER', `http://localhost:${port}`));
  issuer.pathname = issuer.pathname.replace(/\/+$/, '');
  const redirectUris = required(env, 'DEV_IDP_REDIRECT_URIS')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const uri of redirectUris) new URL(uri);
  return {
    host: required(env, 'DEV_IDP_HOST', '127.0.0.1'),
    port,
    issuer,
    client: {
      id: required(env, 'DEV_IDP_CLIENT_ID', 'rooms-dev'),
      secret: required(env, 'DEV_IDP_CLIENT_SECRET'),
      redirectUris,
    },
    passphrase: env.DEV_IDP_PASSPHRASE?.trim() || null,
    emailDomain: required(env, 'DEV_IDP_EMAIL_DOMAIN', 'example.edu').replace(/^@/, ''),
  };
}
