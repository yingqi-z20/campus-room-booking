import { afterEach, describe, expect, it, vi } from 'vitest';

// base.ts reads the deployment's <base href> when it loads; Node has no document.
vi.stubGlobal('document', { baseURI: 'https://example.edu/rooms/' });
const { api, configureApi, setApiSession } = await import('../src/lib/api.ts');

describe('api', () => {
  afterEach(() => {
    setApiSession(null, null);
    vi.restoreAllMocks();
  });

  it('never answers from the browser cache, whatever caching headers a proxy adds', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(
          new Response('{"user":null}', { headers: { 'content-type': 'application/json' } }),
        ),
      );
    await api.get('/auth/session');
    await api.post('/bookings/cancel', { ids: [] });

    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/rooms/api/v1/auth/session',
      '/rooms/api/v1/bookings/cancel',
    ]);
    for (const [, init] of fetch.mock.calls) {
      expect(init).toMatchObject({ cache: 'no-store', credentials: 'same-origin' });
    }
  });

  it('rejects an HTML response in place of a binary attachment', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<title>Sign in</title>', { headers: { 'content-type': 'text/html' } }),
    );
    await expect(
      api.download('/rooms/api/v1/bookings/example/attachment', new AbortController().signal),
    ).rejects.toThrow('Unexpected attachment content type');
  });

  it.each(['another-user', null])(
    'stops a write when refresh changes its owner to %s',
    async (nextUser) => {
      setApiSession('applicant', 'old-token');
      const refreshSession = vi.fn(async () => setApiSession(nextUser, nextUser && 'new-token'));
      configureApi({ refreshSession, onSignedOut: vi.fn() });
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(Response.json({ error: { code: 'CSRF_FAILED' } }, { status: 403 }));

      await expect(api.post('/bookings', {})).rejects.toMatchObject({ code: 'CSRF_FAILED' });
      expect(refreshSession).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledOnce();
    },
  );
});
