import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';

export interface PublicJwk {
  kty: string;
  crv?: string | undefined;
  x?: string | undefined;
  y?: string | undefined;
  kid: string;
  alg: 'ES256';
  use: 'sig';
}

export interface Signer {
  jwk: PublicJwk;
  /** Compact JWS (ES256) over the JSON payload. */
  sign(payload: Record<string, unknown>): string;
}

const b64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');

/** A fresh P-256 signing key; tokens from a previous run stop verifying after a restart. */
export function createSigner(): Signer {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const kid = randomBytes(8).toString('hex');
  const exported = publicKey.export({ format: 'jwk' });
  const jwk: PublicJwk = {
    kty: exported.kty ?? 'EC',
    crv: exported.crv,
    x: exported.x,
    y: exported.y,
    kid,
    alg: 'ES256',
    use: 'sig',
  };
  return {
    jwk,
    sign(payload) {
      const input = `${b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid }))}.${b64url(
        JSON.stringify(payload),
      )}`;
      const signature = sign('sha256', Buffer.from(input), {
        key: privateKey,
        dsaEncoding: 'ieee-p1363',
      });
      return `${input}.${signature.toString('base64url')}`;
    },
  };
}
