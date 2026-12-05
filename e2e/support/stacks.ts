/**
 * The end-to-end setup: one development identity provider, one stand-in language model and
 * two separate application stacks (database + API serving the built web app under /rooms).
 * The desktop and phone runs each have their own bookings.
 */
export const CAMPUS_TZ = 'Asia/Shanghai';
export const BASE_PATH = '/rooms';

export const IDP_PORT = 4181;
export const LLM_PORT = 4182;
export const IDP_ISSUER = `http://localhost:${IDP_PORT}`;
export const IDP_CLIENT = { id: 'rooms-e2e', secret: 'e2e-only-secret' };
/** Passphrase required by the end-to-end identity provider. */
export const IDP_PASSPHRASE = 'e2e-passphrase';

export const STACKS = {
  desk: { port: 4180 },
  mob: { port: 4190 },
} as const;
export type StackName = keyof typeof STACKS;

export const appUrl = (stack: StackName) => `http://localhost:${STACKS[stack].port}${BASE_PATH}`;
export const databaseName = (stack: StackName) => `rooms_test_e2e_${stack}`;

/** A database on the local server (the same one `TEST_DATABASE_URL` points to). */
export function databaseUrl(name: string): string {
  const url = new URL(process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/postgres');
  url.pathname = `/${name}`;
  return url.toString();
}
export const maintenanceUrl = () =>
  process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/postgres';
