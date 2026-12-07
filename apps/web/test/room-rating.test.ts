import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: vi.fn() }));
vi.stubGlobal('document', { baseURI: 'https://example.edu/rooms/', documentElement: {} });
vi.mock('../src/features/rooms/api.ts', () => ({
  useRoomReviews: () => ({
    data: { pages: [{ average: 3.96, count: 25, histogram: [0, 0, 1, 24, 0], items: [] }] },
  }),
}));
const { Rating } = await import('../src/ui/stars.tsx');
const { RoomReviewsCard } = await import('../src/features/rooms/reviews.tsx');

it('shows the public average used for minimum-rating filters on room cards and details', () => {
  const summary = renderToStaticMarkup(
    createElement(Rating, { rating: { average: 3.96, count: 25 } }),
  );
  const details = renderToStaticMarkup(createElement(RoomReviewsCard, { roomId: 'example' }));
  expect(summary).toContain('>3.96<');
  expect(details).toContain('>3.96<');
});
