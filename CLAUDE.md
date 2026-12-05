# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

AGENTS.md (imported above) covers setup, code style, naming and commit conventions; this file adds what it leaves out. The deeper reference is in Chinese: `docs/architecture.md` (design and invariants), `docs/config.md` (every environment variable), `README.md`.

## Commands

```sh
pnpm exec vitest run --project api apps/api/test/bookings.test.ts   # one test file
pnpm exec vitest run --project api -t 'part of a test name'         # by test name
pnpm build && pnpm exec playwright test e2e/specs/booking.spec.ts --project desktop   # one e2e spec
pnpm cli --help   # migrate, admin:create, seed:demo, worker:health
```

- Vitest projects (`vitest.config.ts`): `shared`, `dev-idp`, `web`, `api`. Only `api` needs PostgreSQL; the other three run without a database. Playwright projects: `desktop`, `phone`.
- `TEST_LOG_LEVEL=debug` shows the application's log in API tests (silent by default).
- CI (`.gitlab-ci.yml`) runs `format:check`, `lint`, `typecheck` and `test` on Node 24 and 26; e2e only on the default branch and tags.

### Test databases are created and dropped for you

`pnpm test`, `pnpm e2e` and `pnpm capacity` take their database from the process environment only (`TEST_DATABASE_URL`, `CAPACITY_DATABASE_URL`), never from `.env`. `TEST_DATABASE_URL` defaults to `postgres://localhost:5432/postgres`.

- The `api` project builds a migrated template `rooms_test_tpl_<hash>` and clones it per test file. Its global setup force-drops templates with another hash and clones older than an hour, so two runs must not share a PostgreSQL instance at the same time.
- `pnpm e2e` force-drops and recreates `rooms_test_e2e_desk` and `rooms_test_e2e_mob`, and binds ports 4180, 4190, 4181 and 4182: one run per machine. It tests the production build, hence the `pnpm build` first.
- `pnpm capacity` drops and recreates the database named in `CAPACITY_DATABASE_URL`.

## Architecture

A pnpm monorepo. Node runs the TypeScript sources directly (type stripping, `erasableSyntaxOnly`): no enums, parameter properties or namespaces, and only the web app has a build step.

`apps/api` holds three entry points over the same modules and the same `AppContext` (`config`, `db`, `log`, `sso`, `metrics`): the HTTP API (`src/main.ts`), the worker (`src/worker.ts`) and the CLI (`src/cli.ts`). PostgreSQL is the only store apart from the photo files in `UPLOAD_DIR`; sessions, rate limits and job state are tables. The API also serves the built web app.

### Request path

- `src/app.ts` registers each module's `routes.ts` under `<base path>/api/v1`. Routes are thin: params, body and response are Zod schemas from `@rooms/shared/contracts`, and the handler calls a service function with `ctx` and `actorOf(req)`. Responses are serialized through their schema, so a field the contract lacks never reaches the client, and a mismatch is a 500.
- Expected failures are `throw new AppError(code)`. Codes and their HTTP status live in `packages/shared/src/errors.ts`; a new code needs a message in both `packages/shared/src/i18n/zh-CN.ts` and `en.ts` (enforced by a type assertion and `i18n.test.ts`). The web client renders errors from the code.
- `src/http/security.ts` resolves the session cookie into `req.auth` and checks `Origin` plus `X-CSRF-Token` on every unsafe method.
- The deployment may live under a sub-path: the server rewrites `<base href>` in `index.html`, and the web client derives every URL from it (`apps/web/src/lib/base.ts`). Never hard-code `/api/...` in web code.

### Database access

- `src/db/schema.ts` is only the input of Drizzle Kit. Runtime code does not import it: queries are hand-written SQL with the `sql` tag from `src/db/client.ts`, run through a `Queryable` (`ctx.db` or a `tx`) with the row type declared inline in snake_case. `date` columns arrive as `'YYYY-MM-DD'` strings, `int8` and `numeric` as numbers.
- `ctx.db.tx(fn)` is READ COMMITTED with a 3 s lock timeout (10 s for bulk admin work) and retries the whole transaction on deadlock, so `fn` must be safe to run again; side effects outside the database go in `tx.afterCommit`. Lock and statement timeouts surface as 503 `BUSY`.
- `migrations/0000_initial.sql` also holds SQL that Drizzle Kit does not generate: the extensions, `app_now()`, the triggers (`RM001`–`RM006`), the exclusion constraint `bookings_no_overlap` and the trigram indexes. After `pnpm db:generate`, add anything of that kind to the new migration by hand. The test template is keyed on the migration files, so tests pick up a new migration by themselves.
- Business time is always `app_now()` in SQL, or `tx.now()` (call it after taking locks). Tests replace `app_now()` with a clock they control, so `now()` or `Date.now()` in business logic is untestable.
- A booking is stored as campus `day` + `start_min` + `end_min`; a trigger derives `starts_at` and `ends_at`, which application code never writes. Triggers also allow only the legal status transitions, keep a booking's identity columns immutable, forbid deleting bookings, and make `audit_log` append-only and template versions immutable.

### Protocol for changes that lock rows

Permissions are enforced by the server in `modules/access/access.ts` (room levels `manage` and `edit`); hiding menus in the web client is only a convenience. Writes follow the same order everywhere (`docs/architecture.md`, sections 并发 and 权限):

1. Lock what the change touches: users, then rooms, then bookings, each kind in id order (`for no key update`).
2. Check permissions in a statement of its own after the locks (`allowedRooms`, `assertRoomAccess`), never inside the locking statement: a statement that waits for a lock still reads other tables as of its start.
3. If the change can wait for another lock after that check, end it with `recheckRoomAccess`.
4. Write `audit(tx, actor, …)` and `notify(tx, …)` in the same transaction, notifications last.

### Bookings

Booking is preview, then submit with each row's `stamp` and an idempotency key; a submission whose preview no longer holds returns `STALE_PREVIEW` with a fresh preview in `error.data`. `modules/bookings` is split by step: `evaluate.ts` (pure; physical constraints nobody can bypass versus rules a room's managers can), `context.ts` (loads what the evaluator needs), `submit.ts`, `decide.ts` (approve, reject, revoke), `arbiter.ts` (pure first-come-first-served ordering), `engine.ts` (the status-changing statements and their notification events) and `expire.ts` (run by the worker). Slot and campus-time arithmetic is shared with the web client in `packages/shared/src/schedule.ts`.

### Worker

`src/worker/jobs.ts` lists the periodic jobs (heartbeat, expiring pending requests, no-shows, cleanup); each is a plain function of `ctx` that tests call directly. Mail is drained from `email_outbox` on `NOTIFY rooms_outbox` and every 30 s, with leases so several workers can run. `pnpm dev` does not start the worker.

### Web client

- `src/app/` has the router, session and shell. Each `src/features/<area>/` has an `api.ts` (TanStack Query hooks and query keys over `lib/api.ts`), its pages and its `messages.ts`. Admin pages are lazy routes guarded by `RequireCapability`; `features/admin/pages.ts` maps pages to capabilities.
- `lib/api.ts` attaches the CSRF token, retries once on `CSRF_FAILED` and throws `ApiError` carrying the server's code. Mutation errors are toasted globally (`lib/query.ts`); set `meta.quietErrors` to show one inline, `meta.success` for a success toast.
- Text comes from two layers of catalogs. Interface strings: `defineMessages(zh, en)` in the feature's `messages.ts`, where Chinese is the reference and the compiler rejects an English tree of another shape; register a new area in `i18n/resources.ts`. Admin catalogs sit in `features/admin/messages/`, are registered in `i18n/admin-resources.ts` and load with the admin routes. Codes the server produces (errors, reasons, statuses, notifications): the shared catalogs in `packages/shared/src/i18n/`, also used for e-mail. `useI18n()` gives `t` for the first layer and `tr` for the second. Placeholders are single braces: `{count}`.
- Time on screen is campus time by the server's clock: use `useCampusNow()`, `serverNowMs()` and `i18n/format.ts`, not the browser's time zone or clock.
- Use only the named colours of `src/styles.css` (`ink`, `muted`, `paper`, `surface`, `brand`, …). `test/theme.node.test.ts` fails on raw Tailwind palette classes and hex colours, and checks that the light and dark sets match and meet contrast.
- Web unit tests run in Node without a DOM: they cover pure logic and stub `document` where a module reads it on load.

### Writing tests

- API tests (`apps/api/test`) use the helpers in `test/support/`: `createBookingApp()` and `createWorld(t)` (clock frozen at Monday 2026-12-07 09:00 campus time, with a catalog, a school administrator and a weekday template), `signIn(t, { schoolAdmin, adminOf, grants, departmentId })` returning a `Client` that keeps cookies and the CSRF token over `app.inject`, and `book`, `decide` and `errorCode`. Move time with `t.tdb.setClock(...)`.
- E2E tests import `test` from `e2e/support/test.ts` (fixtures `signIn`, `person`, `db`, `today`). Each test starts at 09:30 on the demo data's Monday, fails on any console error, and asserts on the Chinese interface.

## Other conventions

- Behaviour changes that have not shipped in an image are recorded under 未发布 in `CHANGELOG.md`.
- Environment variables are parsed and validated in `apps/api/src/config.ts` and documented in `docs/config.md` and `.env.example`.
