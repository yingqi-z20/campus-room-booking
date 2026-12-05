import { argon2, randomBytes, timingSafeEqual, type Argon2Parameters } from 'node:crypto';
import { NewPassword } from '@rooms/shared/contracts';

/** OWASP-recommended Argon2id parameters (19 MiB, 2 passes, 1 lane). */
const PARAMS = { memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 } as const;
const PHC = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

function derive(params: Argon2Parameters): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2('argon2id', params, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');

/** Hashes a password into a PHC string: argon2id, version 19, parameters, salt, hash. */
export async function hashPassword(password: string): Promise<string> {
  const nonce = randomBytes(16);
  const hash = await derive({ message: password, nonce, ...PARAMS });
  const params = `m=${PARAMS.memory},t=${PARAMS.passes},p=${PARAMS.parallelism}`;
  return ['', 'argon2id', 'v=19', params, b64(nonce), b64(hash)].join('$');
}

export async function verifyPassword(password: string, phc: string): Promise<boolean> {
  const m = PHC.exec(phc);
  if (!m) return false;
  const expected = Buffer.from(m[5] ?? '', 'base64');
  const actual = await derive({
    message: password,
    nonce: Buffer.from(m[4] ?? '', 'base64'),
    memory: Number(m[1]),
    passes: Number(m[2]),
    parallelism: Number(m[3]),
    tagLength: expected.length,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** True when the stored hash uses weaker parameters than the current ones. */
export function needsRehash(phc: string): boolean {
  const m = PHC.exec(phc);
  return (
    !m ||
    Number(m[1]) < PARAMS.memory ||
    Number(m[2]) < PARAMS.passes ||
    Number(m[3]) !== PARAMS.parallelism
  );
}

let dummy: Promise<string> | undefined;

/** Spends the same time as a real verification (used for unknown usernames). */
export async function verifyDummy(password: string): Promise<false> {
  dummy ??= hashPassword('dummy-password-for-timing');
  await verifyPassword(password, await dummy);
  return false;
}

export type PasswordRule = 'length' | 'username' | 'variety';

/** The first password rule that `password` breaks, or null when it is acceptable. */
export function passwordProblem(password: string, username: string): PasswordRule | null {
  if (!NewPassword.safeParse(password).success) return 'length';
  const lower = password.toLowerCase();
  const user = username.toLowerCase();
  if (user.length >= 3 && lower.includes(user)) return 'username';
  if (new Set(lower).size < 5) return 'variety';
  return null;
}
