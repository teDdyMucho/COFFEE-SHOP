# The Daily Brew Café

Website, online table reservations, staff dashboard and an AI chatbot bridge (n8n) for a coffee shop.
Built from [PRD.md](PRD.md); progress and verification results are in [TASKS.md](TASKS.md).

| | |
|---|---|
| Runtime | Node.js ≥ 22.13 (uses the built-in `node:sqlite` module) |
| Backend | Express 5, REST API, server-side sessions |
| Database | SQLite (single file, WAL mode) |
| Frontend | HTML, CSS and JavaScript modules — no build step |
| Chatbot | Forwarded to an n8n workflow; the site never generates AI replies itself |
| Currency / timezone | PHP (₱) / Asia/Manila |

## Quick start

```bash
npm install            # install dependencies
copy .env.example .env # Windows (macOS/Linux: cp .env.example .env) — then fill in the values
npm start              # http://localhost:3000
```

On first start the server creates the database, loads the sample data and — if `ADMIN_USERNAME`, `ADMIN_EMAIL` and `ADMIN_INITIAL_PASSWORD` are set — creates the first administrator.

| URL | What |
|---|---|
| http://localhost:3000/ | Customer website |
| http://localhost:3000/login | Staff sign-in |
| http://localhost:3000/admin | Admin dashboard (redirects to sign-in when signed out) |
| http://localhost:3000/privacy | Privacy notice |
| http://localhost:3000/api/health | Health check |

### Scripts

| Command | Purpose |
|---|---|
| `npm start` | Start the server |
| `npm run dev` | Start with automatic restart on file changes |
| `npm run seed` | Create missing sample data and the first administrator (safe to repeat) |
| `npm test` | Run the automated test suite (uses a temporary database) |
| `npm run backup` | Write a database snapshot to `backups/` |
| `npm run sheet:sync` | Send queued reservation events to n8n / Google Sheets now and show the queue (`-- --all` re-sends every reservation) |

## Configuration

All configuration is read from environment variables in [config.js](config.js); nothing in `public/` can see them.

| Variable | Required | Description |
|---|---|---|
| `PORT` | no (3000) | HTTP port |
| `NODE_ENV` | no | `development`, `test` or `production` |
| `APP_TIMEZONE` | no (Asia/Manila) | Timezone used to interpret and display reservation times |
| `DATABASE_PATH` | no | SQLite file location |
| `N8N_WEBHOOK_URL` | for the chatbot | Production URL of the n8n Webhook node |
| `N8N_WEBHOOK_AUTH_TOKEN` | recommended | Secret sent to n8n (Header Auth) |
| `N8N_WEBHOOK_AUTH_HEADER` | no (`X-Webhook-Token`) | Name of the header that carries the token |
| `N8N_TIMEOUT_MS` | no (30000) | How long to wait for n8n before answering 504 |
| `N8N_RESERVATION_WEBHOOK_URL` | no | When set, every new reservation and every status change is POSTed here as JSON after it is saved (used to keep a Google Sheet record — see docs/N8N_SETUP.md §6) |
| `N8N_RESERVATION_WEBHOOK_MODE` | no (`wait`) | `wait`: a new booking is confirmed only after n8n's Respond to Webhook node answers; if n8n fails the booking is removed and the customer asked to retry. `background`: confirm at once, send afterwards with retries |
| `N8N_RESERVATION_WEBHOOK_EVENTS` | no (`created,status_changed`) | Which events to send; use `created` when the n8n sheet node uses Append Row |
| `N8N_RESERVATION_WEBHOOK_SEND_AUTH` | no (`false`) | `true` = also send the webhook auth token header to the reservation webhook |
| `AUTOMATION_API_KEY` | for the chatbot | Key n8n must send as `X-API-Key` to `/api/automation/*` |
| `SESSION_SECRET` | **production** | Signs the admin session cookie (≥ 32 characters) |
| `SESSION_TTL_MINUTES` | no (120) | Idle timeout for admin sessions (absolute limit: 12 hours) |
| `ADMIN_USERNAME`, `ADMIN_EMAIL`, `ADMIN_INITIAL_PASSWORD` | first run | Used once to create the first administrator (password ≥ 12 characters) |
| `RESERVATION_DURATION_MINUTES` | no (90) | Seed value; afterwards managed in Admin → Business Settings |
| `CORS_ALLOWED_ORIGINS` | no | Extra browser origins allowed to call the API (empty = same origin only) |
| `TRUST_PROXY` | behind a proxy | Number of reverse proxies in front of the app |

Generate secrets with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Rules: never commit `.env`; remove `ADMIN_INITIAL_PASSWORD` from `.env` once the account exists; in production the server refuses to start without a strong `SESSION_SECRET`.

### Administrator accounts

There is no registration page or API. The first account comes from the environment variables above. Passwords are stored only as bcrypt hashes (cost 12). To reset a password, or add another administrator, stop the server, delete the row from the `admins` table (or use an empty table), set the three `ADMIN_*` variables and run `npm run seed`.

### Replacing the sample data

Everything a visitor sees is stored in the database and editable from the dashboard:

- **Business name, description, address, phone, email, hours, social links** → Admin → Business Settings. The seeded address and phone number are labelled as samples.
- **Menu** → Admin → Menu Management (26 sample products in six categories).
- **Tables** → Admin → Table Management (ten sample tables: four for 2, four for 4, one for 6, one for 8).
- **Closed days** → Admin → Business Settings (Sundays by default). No reservation is accepted on a closed day.
- **Images** → put files in `public/images/` and enter the path (for example `/images/menu/latte.jpg`), or use an `https://` URL. The shipped images are illustrations; see "Known limitations".

## Project structure

```text
server.js            entry point: initialise database, start HTTP server
app.js               Express app factory (security headers, routes, static files)
config.js            environment configuration and validation
routes/              thin HTTP handlers            (menu, reservations, chat, automation, admin, system)
services/            business logic                (menu, availability, reservation, n8n, table, settings, dashboard, admin, retention)
middleware/          auth, validation, rate limiting, error handling
database/            db.js (connection, transactions), schema.sql, seed.js
utils/               errors, logger, time (timezone maths), respond
public/              website, admin dashboard, styles, scripts, images
scripts/backup.js    database snapshot
tests/               automated tests (node:test)
docs/                API.md, N8N_SETUP.md, n8n-workflow.json
```

## How the important parts work

**Reservations.** [services/reservation.service.js](services/reservation.service.js) is the only code that creates reservations; the website and the n8n automation API both call it. Inside one `BEGIN IMMEDIATE` transaction it (1) returns the existing booking if the idempotency key was already used, (2) rejects a second active booking for the same email and start time, (3) re-checks availability, (4) assigns the smallest free table that fits and (5) inserts the row. Because SQLite allows one writer at a time, two requests for the last table cannot both succeed — this is tested with concurrent requests and with separate processes. Pending and Confirmed reservations block a table; cancelling releases it immediately because availability only counts those two statuses.

**Times.** Reservations are entered in `APP_TIMEZONE`, stored as UTC ISO-8601 text and converted back for display ([utils/time.js](utils/time.js)).

**Money.** Prices are integer centavos; pesos are formatted only for display.

**Chatbot.** Browser → `POST /api/chat` → n8n webhook → AI Agent → back. If n8n is not configured, unreachable, slow or returns something unexpected, the API answers 503 / 504 / 502 with the fallback message and the widget shows it. No reply is ever simulated. Setup: [docs/N8N_SETUP.md](docs/N8N_SETUP.md).

**Admin security.** Session cookie (`HttpOnly`, `SameSite=Lax`, `Secure` in production) stored in SQLite; a per-session CSRF token is required on every state-changing request; sign-in is rate-limited; the dashboard page itself redirects to the sign-in page without a session.

## Security summary (PRD §15)

| Control | Implementation |
|---|---|
| Input validation | Every endpoint validates with `Validator` ([middleware/validation.js](middleware/validation.js)); unknown fields are ignored |
| SQL injection | Parameterised statements everywhere; the only interpolated SQL fragments are fixed column names and constants |
| XSS | Frontend builds DOM with `textContent` only (no `innerHTML`); strict Content-Security-Policy without inline script or style |
| CSRF | Synchroniser token (`X-CSRF-Token`) + JSON-only bodies + `SameSite` cookie |
| Passwords | bcrypt, cost 12; identical error and similar timing for unknown user / wrong password |
| Sessions | Persistent SQLite store, idle and absolute expiry, regenerated on sign-in, destroyed on sign-out |
| API key | `/api/automation/*` requires `X-API-Key`, compared in constant time |
| Rate limiting | Per IP: API 600/15 min, reservation create 20/h, lookup 10/15 min, chat 20/min, failed sign-ins 5/15 min |
| CORS | Same origin only unless `CORS_ALLOWED_ORIGINS` lists an origin |
| Payload limit | 20 KB JSON bodies |
| Logging | Structured JSON lines with request id, route and status — never bodies, names, emails or chat text |
| Data retention | Personal details are removed from reservations older than the configured number of days (default 365) |
| AI isolation | The agent's key reaches five customer-level endpoints only; admin routes need a staff session |

## Backup and restore

**Back up** (safe while the server is running):

```bash
npm run backup                 # → backups/coffee-shop-YYYYMMDD-HHMMSS.sqlite
npm run backup -- D:\backups   # or to another directory
```

Schedule this daily (Windows Task Scheduler or cron) and copy the files off the machine.

**Restore:**

1. Stop the server.
2. Replace the file at `DATABASE_PATH` (default `database/coffee-shop.sqlite`) with the snapshot.
3. Delete `coffee-shop.sqlite-wal` and `coffee-shop.sqlite-shm` next to it, if present.
4. Start the server and open `/api/health`.

## Deployment requirements

- Node.js ≥ 22.13 on a host with a **persistent disk** for the SQLite file (not an ephemeral/serverless filesystem). Run **one** application process.
- `NODE_ENV=production`, a strong `SESSION_SECRET`, `AUTOMATION_API_KEY` and `N8N_WEBHOOK_AUTH_TOKEN`.
- Serve over **HTTPS** behind a reverse proxy (nginx, Caddy, a platform load balancer) and set `TRUST_PROXY=1`; admin cookies are `Secure` in production and will not work over plain HTTP.
- Keep the process alive with a supervisor (systemd, PM2, the platform's own).
- Schedule `npm run backup`.
- n8n must be able to reach this server's `/api/automation/*` URLs, and this server must be able to reach the n8n webhook URL.
- Have the privacy notice ([public/privacy.html](public/privacy.html)) reviewed and completed by the business.

## Testing

```bash
npm test
```

Runs 61 tests against a real HTTP server and a temporary database: menu, reservations (validation, hours, overlap, concurrency, idempotency, lookup), chatbot bridge (against a stand-in n8n server) and admin authentication/management. Results of the last run and of the browser walkthrough are recorded in [TASKS.md](TASKS.md).

## Known limitations

See "Unresolved issues" and "Required external configuration" in [TASKS.md](TASKS.md). In short: the live n8n workflow has not been connected or tested; product photography must be supplied by the business; rate limits are per process and in memory.
