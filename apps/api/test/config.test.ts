import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';

const production = {
  NODE_ENV: 'production',
  APP_BASE_URL: 'https://rooms.test/rooms',
  DATABASE_URL: 'postgres://rooms@127.0.0.1:5432/rooms',
  AUTH_SSO_MODE: 'oidc',
  SSO_ISSUER_URL: 'https://idp.rooms.test',
  SSO_CLIENT_ID: 'rooms',
};

describe('configuration', () => {
  it('uses OIDC claim and scope defaults when overrides are left empty', () => {
    const config = loadConfig({ ...production, SSO_CLAIM_USERNAME: '', SSO_SCOPES: '' });
    expect(config.auth.sso).toMatchObject({
      scopes: 'openid profile email',
      claims: { subject: 'sub', username: 'preferred_username' },
    });
  });

  it('requires openid as a separate scope in an OIDC override', () => {
    const scopes = 'profile openid department';
    expect(loadConfig({ ...production, SSO_SCOPES: scopes }).auth.sso?.scopes).toBe(scopes);
    expect(() => loadConfig({ ...production, SSO_SCOPES: 'profile openid_extra' })).toThrow(
      /must include the openid scope[\s\S]*SSO_SCOPES/,
    );
  });

  it('accepts an OAuth2 scope override without openid', () => {
    const config = loadConfig({
      ...production,
      AUTH_SSO_MODE: 'oauth2',
      SSO_AUTHORIZATION_ENDPOINT: 'https://idp.rooms.test/authorize',
      SSO_TOKEN_ENDPOINT: 'https://idp.rooms.test/token',
      SSO_USERINFO_ENDPOINT: 'https://idp.rooms.test/user',
      SSO_SCOPES: 'read_profile',
    });
    expect(config.auth.sso?.scopes).toBe('read_profile');
  });

  it('refuses an http identity provider in production', () => {
    expect(loadConfig(production).auth.sso).toMatchObject({ allowHttp: false });
    expect(() =>
      loadConfig({
        ...production,
        SSO_ALLOW_HTTP: 'true',
        SSO_ISSUER_URL: 'http://idp.rooms.test',
      }),
    ).toThrow(/SSO_ALLOW_HTTP/);
    expect(() => loadConfig({ ...production, SSO_ALLOW_HTTP: 'true' })).toThrow(ConfigError);

    // Development and the end-to-end tests run the local identity provider over http.
    for (const NODE_ENV of ['development', 'test']) {
      const config = loadConfig({
        ...production,
        NODE_ENV,
        APP_BASE_URL: 'http://localhost:5173',
        SSO_ISSUER_URL: 'http://localhost:3001',
        SSO_ALLOW_HTTP: 'true',
      });
      expect(config.auth.sso).toMatchObject({ allowHttp: true });
    }
  });
});
