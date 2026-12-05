# OneBase

> Backend as a Service — TypeScript first, single binary.

Like Pocketbase, but for the TypeScript ecosystem. Define your schema in TypeScript, get a REST API, realtime WebSockets, typed SDK, and an admin UI — all from a single binary.

## Quick start

OneBase runs on [Bun](https://bun.sh). To start a new project:

```bash
bunx @ajomuch92/onebase create my-app
cd my-app
bun install
bun dev
```

`create` writes a `package.json` that depends on `@ajomuch92/onebase`, an example
`schema/posts.ts`, `.env.example`, `.gitignore` and `tsconfig.json`. Your
collections import from the package: `import { defineCollection } from "@ajomuch92/onebase"`.

To work on OneBase itself, clone this repo and run:

```bash
bun install
bun dev
```

Server starts at `http://localhost:3000`. Admin UI at `/admin` — manage
collections, records, indexes, and users from there.

## Database

OneBase supports SQLite (default), MySQL, PostgreSQL, and MS SQL Server.
Configure the engine via environment variables — copy `.env.example` to
`.env` and set:

```bash
# SQLite (default) — nothing else required
ONEBASE_DB_CLIENT=sqlite
ONEBASE_DB_PATH=./onebase.db

# MySQL
ONEBASE_DB_CLIENT=mysql
ONEBASE_DB_URL=mysql://user:password@localhost:3306/onebase
# ...or ONEBASE_DB_HOST/PORT/USER/PASSWORD/NAME/SSL individually

# PostgreSQL
ONEBASE_DB_CLIENT=postgres
ONEBASE_DB_URL=postgres://user:password@localhost:5432/onebase
# ...or ONEBASE_DB_HOST/PORT/USER/PASSWORD/NAME/SSL individually

# MS SQL Server
ONEBASE_DB_CLIENT=mssql
ONEBASE_DB_URL=mssql://user:password@localhost:1433/onebase
# ...or ONEBASE_DB_HOST/PORT/USER/PASSWORD/NAME/SSL individually
```

Each database driver (`mysql2`, `pg`, `mssql`) is only loaded if you
actually select that engine — picking `sqlite` never touches the others,
including in the compiled single-binary build.

> MS SQL Server note: a nonclustered index key can't exceed 900 bytes, so
> the `_ob_sessions.token` and `_ob_migrations.name` columns are capped at
> `NVARCHAR(450)` under the hood (vs. longer limits on the other engines)
> to stay unique-indexable. Not something you need to configure — just
> worth knowing if you're inspecting the schema directly.

Bun loads `.env` automatically — no extra package needed. See
`.env.example` for the full list of variables.

## Rate limiting

Every route under `/api/*` and `/admin/*` is protected by an in-memory,
per-IP rate limiter (`/health` and `/files/*` are excluded — health checks
and static file serving have different traffic shapes). `POST
/api/auth/register` and `POST /api/auth/login` additionally get a much
tighter budget on top of that, since those are the endpoints someone would
actually try to brute-force.

Responses include standard `RateLimit-*` headers, and requests over the
limit get `429 Too Many Requests` with a `Retry-After` header.

Configure it via `.env`:

```bash
ONEBASE_RATE_LIMIT_WINDOW_MS=60000   # window size, ms
ONEBASE_RATE_LIMIT_MAX=300           # requests per window per IP, /api + /admin

ONEBASE_AUTH_RATE_LIMIT_WINDOW_MS=60000
ONEBASE_AUTH_RATE_LIMIT_MAX=10       # requests per window per IP, login/register only

ONEBASE_RATE_LIMIT_DISABLED=false    # set "true" to disable entirely
ONEBASE_TRUST_PROXY=false            # set "true" when a reverse proxy sets X-Forwarded-For
```

Clients are identified by the socket's IP. Behind nginx/Cloudflare/etc.
every request arrives from the proxy's IP, so set `ONEBASE_TRUST_PROXY=true`
to key on `X-Forwarded-For` / `X-Real-IP` instead — leave it off otherwise,
since those headers are client-controlled without a proxy overwriting them.

The limiter is in-process, which is the right default for OneBase's
single-binary model. If you run multiple OneBase instances behind a load
balancer, put a shared limiter (e.g. Redis-backed, or your gateway/proxy's
own) in front instead — each instance would otherwise track its own
independent counters.

## Define a collection

```typescript
// schema/posts.ts
import { defineCollection } from "@ajomuch92/onebase";

export const posts = defineCollection({
  name: "posts",
  fields: {
    title: { type: "string", required: true },
    body: { type: "text" },
    published: { type: "boolean", default: false },
  },

  hooks: {
    beforeCreate: async (data, ctx) => {
      // Modify data before insert — fully typed
      return data;
    },
  },
});
```

That's it. OneBase automatically creates:

- `GET    /api/posts` — list with filtering, search, sorting, pagination
- `GET    /api/posts/:id` — get one
- `POST   /api/posts` — create
- `PATCH  /api/posts/:id` — update
- `DELETE /api/posts/:id` — delete
- WebSocket events for all CRUD operations (`/realtime`) — each subscriber
  only receives records its `read` permission allows

Only collections are reachable this way; OneBase's own `_ob_*` tables are not.

### Field options

Every write is validated against the collection's fields: unknown fields,
wrong types and missing `required` fields are rejected with a `400` and a
message naming the field. `id`, `created_at` and `updated_at` are managed by
OneBase and ignored if sent.

| Option | Applies to | Meaning |
| --- | --- | --- |
| `type` | all | `string`, `text`, `number`, `boolean`, `date`, `datetime`, `json`, `relation`, `file` |
| `required` | all | Must be present and non-empty |
| `default` | all | Column default when the field is omitted on create |
| `unique` | all | No two records may share the value (`409` on conflict) |
| `min` / `max` | `number`, `string`, `text` | Value range for numbers, length range for text |
| `pattern` | `string`, `text` | Regular expression the value must match |
| `enum` | `string`, `text` | List of allowed values |
| `hidden` | all | Never returned to non-admins (REST, `expand`, realtime), and they can't filter or sort by it |
| `collection`, `multiple` | `relation` | Target collection; `multiple: true` stores an array of ids |

```typescript
fields: {
  title:  { type: "string", required: true, min: 3, max: 120 },
  status: { type: "string", enum: ["draft", "published"], default: "draft" },
  slug:   { type: "string", pattern: "^[a-z0-9-]+$", unique: true },
  rating: { type: "number", min: 0, max: 5 },
  notes:  { type: "text", hidden: true }, // admins only
}
```

`boolean` fields come back as `true`/`false` and `json` fields as parsed
JSON. These options are set in code; the admin UI's collection editor
doesn't expose `min`/`max`/`pattern`/`enum`/`hidden`/`default` yet.

To reject a request from a hook with your own message, throw `ApiError`
(exported from `src/index.ts`): `throw new ApiError("Title is taken", 409)`.
Any other error is logged and answered with a generic `500`.

### Querying

```
GET /api/posts?published=true                  equality
GET /api/posts?rating[gte]=4&rating[lt]=5      operators: eq ne gt gte lt lte like in
GET /api/posts?status[in]=draft,published
GET /api/posts?title[like]=Hello%25            SQL LIKE (% and _ wildcards)
GET /api/posts?q=bun                           case-insensitive search across string/text fields
GET /api/posts?sort=title&order=asc&limit=20&offset=40
GET /api/posts?expand=authorId,tagIds          resolve relations into record.expand
```

Conditions are ANDed. `limit` defaults to 50 and is capped at 500.

### Permissions

Each action (`list`, `read`, `create`, `update`, `delete`, `upload`) takes
`'public'`, `'auth'` (any signed-in user — the default), `'admin'`, a list
of roles, or a function. Function rules only run for signed-in users;
anonymous callers only pass `'public'`.

```typescript
import { defineCollection, PRESETS } from "@ajomuch92/onebase";

defineCollection({
  name: "notes",
  fields: { text: { type: "text" }, authorId: { type: "relation", collection: "users" } },
  permissions: {
    // Row-level list: return a filter instead of true/false and each
    // user only ever lists the rows that match it.
    list:   ({ user }) => user!.role === "admin" || { authorId: user!.id },
    read:   ({ user, record }) => record?.authorId === user!.id,
    create: "auth",
    update: ({ user, record }) => record?.authorId === user!.id,
    delete: ({ user, record }) => record?.authorId === user!.id,
  },
});
```

Presets: `PRESETS.PUBLIC`, `PUBLIC_READ`, `PRIVATE`, `ADMIN_ONLY`,
`OWNER(field)` (everyone signed in reads, only the owner or an admin
changes) and `OWNER_ONLY(field)` (the example above as one line: fully
private rows, with the owner field stamped on create).

## Generate typed SDK

```bash
bun run generate
```

Outputs `sdk/index.ts` with full TypeScript types for your collections:

```typescript
import OneBase from "./sdk/index.ts";

const client = new OneBase("http://localhost:3000");
await client.login("me@example.com", "password");

// Fully typed — TypeScript knows the shape of posts
const { items } = await client.posts.list({
  filter: { published: true, "rating[gte]": 4 },
  q: "bun",
});

// Realtime subscription
const unsubscribe = client.posts.subscribe((event, record) => {
  console.log(event, record); // 'create' | 'update' | 'delete'
});
```

## Auth

```
POST /api/auth/register                { email, password }
POST /api/auth/login                   { email, password }  → { token, expiresAt, user }
POST /api/auth/logout
GET  /api/auth/me
POST /api/auth/refresh                 → { token, ... }  trades the current token for a fresh 7-day one
POST /api/auth/change-password         { currentPassword, newPassword }  → { token, ... }
POST /api/auth/request-verification    re-sends the verification email
POST /api/auth/verify                  { token }
POST /api/auth/request-password-reset  { email }
POST /api/auth/reset-password          { token, password }
```

Send the token as `Authorization: Bearer <token>`. New accounts always get
the `user` role — roles are assigned by an admin (`/admin`). Changing or
resetting a password signs that user out everywhere.

Registering sends a verification email, and a password reset sends a reset
email. OneBase has no mail transport of its own: register one, and build
the link to your own frontend, which then posts the token back to
`/api/auth/verify` or `/api/auth/reset-password`:

```typescript
// schema/mailer.ts
import { defineAuthMailer } from "@ajomuch92/onebase";

defineAuthMailer(async ({ type, email, token }) => {
  // type: "verify" | "reset" — tokens last 3 days / 1 hour
  await myMailProvider.send({ to: email, link: `https://myapp.com/${type}?token=${token}` });
});
```

Without a mailer the token is printed to the server log, which is enough
for development.

Tokens are signed with `ONEBASE_JWT_SECRET`. If it's unset, OneBase
generates a random secret on first start and keeps it in the database.

## CLI

```bash
onebase start              # Start server
onebase create my-app      # Scaffold a new project in ./my-app
onebase generate           # Generate SDK (-o ./sdk/index.ts)
onebase openapi            # Generate OpenAPI spec (-o ./openapi.json)
onebase migrate            # Sync schema to DB
onebase info               # List collections and plugins
onebase start --port 8080  # Custom port
onebase start --db /data/app.db  # Custom DB path
onebase start --jobs ./jobs       # Custom cron jobs directory (default ./jobs)
onebase --help             # List every command and option (also: -h, help)
```

In a checkout of this repo, `bun install` registers the `onebase` command
for you (its `prepare` script runs `bun link`, which symlinks `~/.bun/bin/onebase` to this checkout), so
it always runs your current source. It reads `schema/`, `jobs/`, `.env` and
the SQLite file from the directory you run it in. To remove it: `bun unlink`.
Without the link, the same commands work as `bun run src/cli/index.ts <command>`.

## OpenAPI

```bash
bun run src/cli/index.ts openapi -o openapi.json
```

Writes an OpenAPI 3 document for your code-defined collections and the
auth endpoints — field validations included — ready for Swagger UI,
Postman or a client generator. A running server also serves it, including
collections created in the admin UI, at `GET /admin/api/openapi.json`
(admin token required).

## Schema changes

On start (and on `migrate`) OneBase creates missing tables and adds missing
columns. Removed fields are only dropped when `ONEBASE_ALLOW_DESTRUCTIVE=true`.
Changing a field's type or `unique` flag on an existing column is not
migrated — do that by hand, or with an index from the admin UI. A
`required` field added to a collection that already has rows is created
nullable (existing rows have no value for it); the API still enforces it
on every write.

## Tests

```bash
bun test                       # in-memory SQLite
ONEBASE_TEST_REAL_DB=true bun test   # the ONEBASE_DB_* engine — needs an empty database
```

## Build single binary

```bash
bun run build
# → ./onebase(.exe)  (single executable, no runtime needed)
```

This runs two steps: `build:admin` pre-compiles the admin UI into
`src/api/admin/client.generated.txt` (embedded into the binary — the admin
panel can't be bundled at runtime from inside a compiled exe), then `bun
build --compile` produces the executable. Always run `bun run build` (not
the raw `bun build --compile ...` command) so both steps happen.

### Running the built binary

Run it from a terminal, not by double-clicking it in a file explorer —
on Windows especially, a console app opened that way spawns a window that
closes immediately if it exits or errors, so it looks like "nothing
happens" even when something actually went wrong.

```bash
./onebase start              # from the directory you want the DB/schema/uploads to live in
./onebase start --port 8080
./onebase start --db /data/app.db
```

On the very first run (no users in the DB yet), OneBase pauses to
interactively prompt for an admin email/password — another reason a
terminal is required. To skip the prompt (servers, CI, containers), set
these env vars before starting:

```bash
ONEBASE_ADMIN_EMAIL=admin@example.com
ONEBASE_ADMIN_PASSWORD=change-me-please
```

The binary needs a `schema/` directory next to it (or pointed to via
`--schema`) to load your collections, and reads `.env` from its working
directory the same way `bun dev` does.

> **Known limitation:** collections and cron jobs defined in `schema/`/
> `jobs/` don't currently work when run from the *compiled* binary (they
> work fine under `bun run`/`bun dev`/`onebase`) — those files
> `import ... from "@ajomuch92/onebase"`, which the exe can't resolve to the copy
> baked into itself, so it stops with "Cannot find package '@ajomuch92/onebase'". Until
> that's fixed, use `onebase start` (or `bun run src/cli/index.ts start`) for anything that
> relies on `schema/`/`jobs/` files. Also note that only SQLite is
> currently usable from the compiled binary — `mysql`/`postgres`/`mssql`
> as `ONEBASE_DB_CLIENT` crash on startup there (a `bun build --compile`
> limitation with dynamically-loaded npm packages), though all four work
> fine under `bun run`.

## Cron jobs

```typescript
// jobs/cleanup-sessions.ts
import { defineCronJob } from "@ajomuch92/onebase";

defineCronJob({
  name: "cleanup-expired-sessions",
  schedule: "0 3 * * *", // every day at 03:00, server time
  run: async (ctx) => {
    // ctx.store is a small persistent KV, handy for tracking a cursor
    // between runs — same idea as the plugin store below.
    console.log("running cleanup");
  },
});
```

Drop files in `jobs/` (or point `--jobs` at another directory) the same way
you drop collection definitions in `schema/` — each one registers itself on
import. Jobs run in-process on Bun's built-in scheduler
([docs](https://bun.com/docs/runtime/cron)). Schedules are interpreted in
the server process's timezone — start it with `TZ=UTC` if you want UTC —
and there's no per-job timezone override. See
`jobs/cleanup-sessions.ts` for a real one: sessions are never deleted except
on explicit logout, so this sweeps out ones that have already expired.

Manage jobs from the admin API (admin-only):

```
GET  /admin/api/jobs             List jobs with next/previous run time
POST /admin/api/jobs/:name/run   Trigger a job immediately, outside its schedule
```

## Write a plugin

```typescript
import { registerPlugin } from "@ajomuch92/onebase";

registerPlugin({
  name: "audit-log",
  version: "1.0.0",

  async setup(api) {
    // runs once on startup
  },

  hooks: {
    afterCreate: async (collection, record, ctx) => {
      console.log(`[audit] ${ctx.userId} created in ${collection}`);
    },
  },
});
```

## Project structure

```
OneBase/
├── src/
│   ├── core/
│   │   ├── db.ts            DB adapter singleton, system tables
│   │   ├── drivers/         SQLite / MySQL / PostgreSQL / MS SQL adapters
│   │   ├── collections.ts   Dynamic CRUD engine, validation, filters
│   │   ├── permissions.ts   Permission rules + presets
│   │   ├── auth.ts          JWT + sessions, verification / reset
│   │   ├── errors.ts        ApiError
│   │   ├── router.ts        Hono + auto-generated routes
│   │   └── realtime.ts      WebSocket pub/sub
│   ├── api/
│   │   ├── rest.ts          Auth endpoints
│   │   ├── sdk-gen.ts       SDK generator
│   │   ├── openapi.ts       OpenAPI generator
│   │   └── admin/           Admin UI
│   ├── plugins/
│   │   ├── loader.ts        Plugin registry + hook runner
│   │   └── types.ts         Plugin interfaces
│   ├── cli/
│   │   ├── index.ts         CLI entry point
│   │   └── create.ts        `onebase create` project template
│   └── index.ts             Public API exports
├── schema/                  Your collections go here
├── jobs/                    Your cron jobs go here
└── sdk/                     Auto-generated TypeScript SDK
```

## Stack

- **Runtime**: [Bun](https://bun.sh) — fast runtime, SQLite built-in, single binary output
- **HTTP**: [Hono](https://hono.dev) — lightweight, fast, TypeScript-first
- **DB**: pluggable adapters (SQLite via `bun:sqlite`, MySQL via `mysql2`, PostgreSQL via `pg`, MS SQL Server via `mssql`) over raw SQL
- **Auth**: JWT via `jsonwebtoken` + bcrypt password hashing

## Roadmap

- [x] Schema sync (new tables and columns)
- [ ] Column type / unique migrations
- [x] File uploads
- [x] MySQL / PostgreSQL / MS SQL adapters
- [ ] OAuth2 providers
- [x] Row-level permissions
- [x] Field validation, hidden fields
- [x] Email verification, password reset, token refresh
- [x] OpenAPI spec
- [ ] Plugin marketplace

## License

[MIT](LICENSE)
