# Repository Guidelines

## Project Structure

- `apps/api/src/modules/` groups Fastify routes and services by domain. The API, worker, and CLI share the Drizzle schema in `apps/api/src/db/schema.ts`.
- `apps/web/src/features/` contains React screens. Put reusable components in `apps/web/src/ui/` and static assets in `apps/web/public/`.
- Define request and response schemas in `packages/shared/src/contracts/` so both apps use the same Zod definitions. The local identity provider lives in `tools/dev-idp/`.

## Local Development and Build

For local development, use Node.js 24 (24.11+), pnpm 11.28.8, and PostgreSQL 18. From the repository root, install dependencies and prepare the default local database.

```sh
pnpm install --frozen-lockfile
createdb -h localhost -T template0 -E UTF8 rooms_dev
cp .env.example .env
pnpm db:migrate
```

- `pnpm db:seed-demo` loads sample rooms and users into an empty, migrated database.
- `pnpm dev` starts the API, web app (`http://localhost:5173`), and identity provider. Run `pnpm --filter @rooms/api dev:worker` in another terminal for booking expiry, no-shows, and mail.
- `pnpm build` builds the frontend into `apps/web/dist/`. Node runs the API directly from its TypeScript sources.
- After editing the Drizzle schema, run `pnpm db:generate` and review the SQL in `apps/api/migrations/`.

## Coding Style and Naming

Use strict TypeScript and two-space indentation. Mark type-only imports with `type` and include file extensions on relative imports. Use kebab-case filenames and PascalCase React components, as in `room-photos.tsx` and `RoomPhotos`. Keep Chinese and English feature text together in `messages.ts`.

Prettier uses single quotes and a 100-column print width. Run `pnpm format:check`, `pnpm lint` (ESLint), and `pnpm typecheck` before submitting.

## Testing

Run `pnpm test` for Vitest. Place `*.test.ts` files in each app’s or the identity provider’s `test/` directory, or beside shared code under `packages/shared/src/`. CI checks that tests pass, with no minimum coverage percentage.

For integration and browser tests, export `TEST_DATABASE_URL` in your shell for a dedicated PostgreSQL instance where tests can create and drop databases. Put Playwright tests in `e2e/specs/*.spec.ts`. Install Chromium once with `pnpm exec playwright install chromium`, then run `pnpm e2e` for desktop and phone viewports.

## Commits and Merge Requests

Use a short commit subject that names the change, following the initial commit’s `初始化空间预约系统`. In GitLab merge requests, describe the behavior change, link any related issue, and list the checks run. Include screenshots for visible UI changes.
