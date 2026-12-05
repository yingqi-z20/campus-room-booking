import { afterEach, describe, expect, it, vi } from 'vitest';

// base.ts reads the deployment's <base href> when it loads; Node has no document.
vi.stubGlobal('document', { baseURI: 'https://example.edu/rooms/' });
const { api } = await import('../src/lib/api.ts');

describe('api', () => {
  afterEach(() => {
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
});
