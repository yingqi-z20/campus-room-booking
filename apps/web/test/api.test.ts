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

  it('refreshes the session on a gateway 401 only for requests to other endpoints', async () => {
    const onSignedOut = vi.fn();
    configureApi({ refreshSession: vi.fn(), onSignedOut });
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('Expired', { status: 401 }),
    );
    await expect(api.get('/auth/session')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(onSignedOut).not.toHaveBeenCalled();
    await expect(api.get('/bookings/mine')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(onSignedOut).toHaveBeenCalledOnce();
  });

  it('still retries ordinary writes once with the refreshed token for the same user', async () => {
    setApiSession('applicant', 'old-token');
    const refreshSession = vi.fn(async () => setApiSession('applicant', 'new-token'));
    configureApi({ refreshSession, onSignedOut: vi.fn() });
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ error: { code: 'CSRF_FAILED' } }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));

    await expect(api.post('/bookings', {})).resolves.toEqual({ ok: true });
    expect(refreshSession).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]?.[1]?.headers).toMatchObject({ 'x-csrf-token': 'new-token' });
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
