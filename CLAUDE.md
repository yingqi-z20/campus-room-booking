# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

AGENTS.md covers setup, code style, naming and commit conventions. See the Chinese [architecture guide](docs/architecture.md), [configuration reference](docs/config.md) and [README](README.md) for details.

## Commands

Set `TEST_DATABASE_URL` to a dedicated PostgreSQL instance before running API or browser tests. Check the [database cleanup and concurrency rules](README.md#测试和检查) first.

```sh
pnpm exec vitest run --project api apps/api/test/bookings.test.ts   # one test file
pnpm exec vitest run --project api -t 'part of a test name'         # by test name
pnpm build && pnpm exec playwright test e2e/specs/booking.spec.ts --project desktop   # one e2e spec
pnpm cli --help   # migrate, admin:create, seed:demo, worker:health
```

- Vitest defines `shared`, `dev-idp`, `web` and `api` in `vitest.config.ts`. Only `api` needs PostgreSQL. The Playwright projects are `desktop` and `phone`.
- `TEST_LOG_LEVEL=debug` shows the application's log in API tests (silent by default).
- [GitLab CI](.gitlab-ci.yml) runs `format:check`, `docs:check`, `lint`, `typecheck` and `test` on Node 24 and 26. E2E runs automatically on the default branch and tags, and is available as a manual job on other branches. On Linux, use `LC_ALL=C.UTF-8` as in CI if Chromium saves a Chinese attachment name as `download`.

### Test databases are created and dropped for you

`pnpm test`, `pnpm e2e` and `pnpm capacity` take their database from the process environment only (`TEST_DATABASE_URL`, `CAPACITY_DATABASE_URL`), never from `.env`. `TEST_DATABASE_URL` defaults to `postgres://localhost:5432/postgres`.

- The `api` project builds a migrated template `rooms_test_tpl_<hash>` and clones it per test file. Its global setup force-drops templates with another hash and clones older than an hour, so two runs must not share a PostgreSQL instance at the same time.
- `pnpm e2e` force-drops and recreates `rooms_test_e2e_desk` and `rooms_test_e2e_mob` and binds ports 4180, 4190, 4181 and 4182. Run one suite at a time per machine and per database instance. The script builds the web app automatically. Run `pnpm build` first when invoking Playwright directly.
- `pnpm capacity` force-drops and recreates the database named in `CAPACITY_DATABASE_URL` by default. Give it a separate database such as `rooms_test_capacity`. [Reusing a capacity database](docs/capacity.md) with `--reuse` still writes data.

## Architecture

A pnpm monorepo. Node runs the TypeScript sources directly (type stripping, `erasableSyntaxOnly`): no enums, parameter properties or namespaces, and only the web app has a build step.

`apps/api` has three entry points sharing the domain modules and database schema. The HTTP API (`src/main.ts`) serves the built web app. The worker (`src/worker.ts`) runs scheduled jobs and delivers mail. The CLI (`src/cli.ts`) handles migrations and administration. PostgreSQL stores sessions, job state and shared rate limits. Per-minute HTTP limits are in memory in each API process. `UPLOAD_DIR` stores room and review photos in `photos/` and original booking attachments in `attachments/`.

### Request path

- `src/app.ts` mounts business routes under `<base path>/api/v1`. For JSON routes use Zod schemas from `@rooms/shared/contracts` for params, body and response. Pass `ctx` and, for authenticated operations, `actorOf(req)` to the service. Response schema validation failures return HTTP 500. See [file transfers](docs/architecture.md#接口与文件传输) for multipart and download formats.
- Expected failures use `throw new AppError(code)`. Codes and their HTTP status live in `packages/shared/src/errors.ts`. Each new code needs a message in both `packages/shared/src/i18n/zh-CN.ts` and `en.ts` (enforced by a type assertion and `i18n.test.ts`). The web client renders errors from the code.
- `src/http/security.ts` resolves the session cookie into `req.auth`. API writes check `Origin` when present and otherwise consult `Sec-Fetch-Site`. Authenticated writes also require `X-CSRF-Token`, except for password sign-in. See the [request checks](docs/architecture.md#登录和安全) for accepted values.
- For deployments under a sub-path, the API rewrites `<base href>` in the built `index.html`. Use the URL helpers in `apps/web/src/lib/base.ts`. Keep the default Vite dev server at the root because it proxies only `/api`. Test sub-paths with the built app, as E2E does under `/rooms`.

### Database access

- `src/db/schema.ts` is only the input of Drizzle Kit. Runtime code does not import it: queries are hand-written SQL with the `sql` tag from `src/db/client.ts`, run through a `Queryable` (`ctx.db` or a `tx`) with the row type declared inline in snake_case. `date` columns arrive as `'YYYY-MM-DD'` strings, `int8` and `numeric` as numbers.
- `ctx.db.tx(fn)` defaults to READ COMMITTED, a 3 s lock timeout and a 30 s statement timeout. Some bulk admin operations allow 10 s to acquire a lock. Deadlocks and serialization failures trigger up to two retries of the whole transaction. Keep `fn` safe to repeat and use `tx.afterCommit` for effects that depend on a successful commit. Lock and statement timeouts surface as 503 `BUSY`.
- `ctx.db.readSnapshot(fn)` uses a read-only REPEATABLE READ transaction. Use it when a multi-query read needs a consistent view, as in directory pages, attendance records and statistics.
- `migrations/0000_initial.sql` also holds SQL that Drizzle Kit does not generate: the extensions, `app_now()`, the triggers (`RM001`–`RM006`), the exclusion constraint `bookings_no_overlap` and the trigram indexes. After `pnpm db:generate`, add anything of that kind to the new migration by hand. The test template is keyed on the migration files, so tests pick up a new migration by themselves.
- Business time is always `app_now()` in SQL, or `tx.now()` (call it after taking locks). Tests replace `app_now()` with a clock they control, so `now()` or `Date.now()` in business logic is untestable.
- A booking is stored as campus `day` + `start_min` + `end_min`; a trigger derives `starts_at` and `ends_at`, which application code never writes. Triggers also allow only the legal status transitions, keep a booking's identity columns immutable, forbid deleting bookings, and make `audit_log` append-only and template versions immutable.

### Protocol for changes that lock rows

The server enforces room capabilities (`manage` and `edit`) in `modules/access/access.ts`. Follow the [locking](docs/architecture.md#并发) and [permission](docs/architecture.md#权限) conventions when adding writes.

1. Acquire the necessary locks in order, starting with users, then rooms, bookings and files. Explicit multi-row locks usually follow ID order. QR check-in orders bookings by start time and then ID. Role changes and account disabling lock the singleton `instance` row before users.
2. Check room permissions in a separate statement after locking the targets (`allowedRooms`, `assertRoomAccess`). A query that waits for a lock still reads other tables as of its start.
3. Write any audit entries and notifications in the same transaction.
4. If a write might have waited for another lock after the first check, recheck permissions before committing, including after queuing mail. Use the check for the relevant scope, such as `recheckRoomAccess` or `recheckSchoolAdmin`.

### Bookings

Preview a batch before submitting it with each row's `stamp` and an idempotency key. A stale preview returns `STALE_PREVIEW` with a fresh preview in `error.data`. See the [booking flow](docs/architecture.md#预约) for merging adjacent slots, attachments and cancellation rules.

- Under `modules/bookings`, `context.ts` loads inputs for `evaluate.ts`. Managers can bypass room rules but must satisfy physical constraints. Slot and campus-time arithmetic is shared with the web client in `packages/shared/src/schedule.ts`.
- `submit.ts` handles submission and applicant cancellation. `decide.ts` handles approval, rejection and revocation. `arbiter.ts` processes the **selected** requests in creation order, breaking ties by ID. `expire.ts` runs in the worker.
- `engine.ts` changes booking status and builds notification events. Use `closeBookings` for withdrawals so early no-shows and related penalties are reversed. If the affected users become known only after locking bookings, it uses `FOR NO KEY UPDATE NOWAIT` to avoid waiting in reverse order. Contention rolls back the transaction with 503 `BUSY`.

### Worker

`src/worker/jobs.ts` lists heartbeat, expiry, no-show detection, hourly cleanup and the daily `sweep-attachments` job. Hourly cleanup removes expired unclaimed attachments. The daily sweep reconciles the attachment directory with the database. The mail loop checks `email_outbox` on `NOTIFY rooms_outbox` and polls at least every 30 s when idle. Workers claim mail with leases. Start the worker separately from `pnpm dev`.

### Web client

- `src/app/` has the router, session and shell. Feature pages and messages live in `src/features/<area>/`. Most areas have an `api.ts` with TanStack Query hooks and query keys over `lib/api.ts`. Account and sign-in hooks live in `src/app/account.ts`, and QR check-in reuses `features/mine/api.ts`. Admin pages are lazy routes guarded by `RequireCapability`. See `features/admin/pages.ts` for the capability map.
- `lib/api.ts` attaches the CSRF token, retries once on `CSRF_FAILED` and throws `ApiError` carrying the server's code. Mutation errors are toasted globally (`lib/query.ts`); set `meta.quietErrors` to show one inline, `meta.success` for a success toast.
- Text comes from two layers of catalogs. Interface strings: `defineMessages(zh, en)` in the feature's `messages.ts`, where Chinese is the reference and the compiler rejects an English tree of another shape; register a new area in `i18n/resources.ts`. Admin catalogs sit in `features/admin/messages/`, are registered in `i18n/admin-resources.ts` and load with the admin routes. Codes the server produces (errors, reasons, statuses, notifications): the shared catalogs in `packages/shared/src/i18n/`, also used for e-mail. `useI18n()` gives `t` for the first layer and `tr` for the second. Placeholders are single braces: `{count}`.
- Time on screen is campus time by the server's clock: use `useCampusNow()`, `serverNowMs()` and `i18n/format.ts`, not the browser's time zone or clock.
- Use only the named colours of `src/styles.css` (`ink`, `muted`, `paper`, `surface`, `brand`, …). `test/theme.node.test.ts` fails on raw Tailwind palette classes and hex colours, and checks that the light and dark sets match and meet contrast.
- Web unit tests run in Node without a DOM: they cover pure logic and stub `document` where a module reads it on load.

### Writing tests

- API tests (`apps/api/test`) use the helpers in `test/support/`: `createBookingApp()` and `createWorld(t)` (clock frozen at Monday 2026-12-07 09:00 campus time, with a catalog, a school administrator and a weekday template), `signIn(t, { schoolAdmin, adminOf, grants, departmentId })` returning a `Client` that keeps cookies and the CSRF token over `app.inject`, and `book`, `decide` and `errorCode`. Move time with `t.tdb.setClock(...)`.
- E2E tests import `test` from `e2e/support/test.ts` (fixtures `signIn`, `person`, `db`, `today`). Each test starts at 09:30 on the demo data's Monday. The page fixtures fail on uncaught errors and console errors except messages matching `/Failed to load resource/`. Assert the expected outcome of network requests explicitly, including intentional failures.

## Other conventions

- Behaviour changes that have not shipped in an image are recorded under 未发布 in `CHANGELOG.md`.
- Environment variables are parsed and validated in `apps/api/src/config.ts` and documented in `docs/config.md` and `.env.example`.
