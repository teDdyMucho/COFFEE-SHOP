# TASKS — The Daily Brew Café

Development checklist derived from [PRD.md](PRD.md). A task is ticked only after it was implemented **and** verified; what "verified" means for each phase is in the [Verification log](#verification-log).

Legend: `[x]` done and verified · `[ ]` not done · `[~]` partly done (see note)

**Status (2026-12-09):** Phases 1–6 implemented. 61/61 automated tests and 56/56 browser checks pass. One Must-Have item is open because it needs something outside this workspace: connecting and testing a real n8n workflow.

---

## Workspace inspection (PRD §21)

- [x] Inspect workspace — contained only `PRD.md`; not a git repository; no existing code or dependencies.
- [x] Confirm toolchain — Node v22.13.1, npm 10.9.2, git 2.48.1 (nothing reinstalled).
- [x] Read PRD completely.
- [x] Write this implementation plan.

## Implementation plan (summary)

| Layer | Approach |
|---|---|
| Server | Express 5 app factory (`app.js`) + `server.js` entry point, so tests can start isolated instances |
| Database | SQLite through Node's built-in `node:sqlite`; schema in `database/schema.sql`; UTC ISO-8601 timestamps |
| Business logic | `services/*` — routes stay thin; public and automation reservation endpoints call the same service |
| Booking safety | `BEGIN IMMEDIATE` transaction: re-check availability → assign best-fit table → insert; idempotency key is `UNIQUE` |
| Auth | `express-session` with a SQLite-backed store, bcrypt hashes, per-session CSRF token, rate-limited login |
| Chatbot | Browser → `POST /api/chat` → n8n webhook. No AI output is ever generated or simulated locally |
| Frontend | Static HTML/CSS/ES modules in `public/`, strict CSP (no inline script/style), Lucide icons served locally |
| Tests | `node:test` + `fetch` against a real server on an ephemeral port with a temporary database |

---

## Phase 1 — Project Foundation

- [x] `package.json`, scripts (`start`, `dev`, `seed`, `backup`, `test`), install only required dependencies
- [x] `.env.example` (all PRD §13 variables) and `.gitignore` (excludes `.env`, database files)
- [x] `config.js` — environment loading and validation, no insecure production defaults
- [x] Folder structure per PRD §16
- [x] `database/schema.sql` — categories, menu_items, tables, reservations, admins, business_settings, sessions; FK enforcement; indexes
- [x] `database/db.js` — connection, pragmas, schema init, transaction helper
- [x] `database/seed.js` — 6 categories, 26 sample products, 6 tables, business settings, admin provisioning from env
- [x] Express server with security headers, payload limits, restricted CORS, structured logging, error handler
- [x] `GET /api/health`
- [x] Standard API response envelope (PRD §11.4)
- [x] Phase 1 verified: server boots, database initialises, health endpoint responds

## Phase 2 — Customer Website

- [x] FR-002 API: `GET /api/menu` (category filter, search), `GET /api/menu/:id`, `GET /api/categories`
- [x] `GET /api/business-info`
- [x] FR-001 Homepage: nav, hero, intro, featured, bestsellers, about, reservation CTA, hours, contact, social, footer
- [x] Sticky navigation, smooth scrolling, mobile menu
- [x] FR-002 Menu UI: cards, category filter, search, ₱ prices, Sold Out badge, loading/empty/error states
- [x] Brand palette, typography, responsive layout (320px → desktop)
- [x] Business info rendered from the API (sample data replaceable without code changes)
- [x] Privacy notice page
- [x] `tests/menu.test.js` passing (13 tests)
- [~] Photography — the layout is built around product/hero images, but the shipped images are original SVG illustrations (one per category). Real photographs must be supplied by the business; see Unresolved issues #2.

## Phase 3 — Reservation System

- [x] `services/availability.service.js` — operating hours, duration, capacity, overlap detection
- [x] `GET /api/availability` (single slot and full-day slot list)
- [x] `services/reservation.service.js` — validation, atomic creation, best-fit table assignment
- [x] Reject past dates/times, out-of-hours, beyond-closing, over-capacity
- [x] Idempotency key support + duplicate-submission protection
- [x] Unique reference number generation (`DB-XXXXXXXX`)
- [x] `POST /api/reservations` (defaults to Confirmed)
- [x] `POST /api/reservations/lookup` — reference + email must both match; rate-limited; no information leak
- [x] FR-003 Reservation form UI with live availability, validation messages, confirmation panel
- [x] FR-004 Lookup UI
- [x] `tests/reservation.test.js` passing (18 tests, incl. overlap, concurrency in-process and across processes, idempotency, cancel-releases-table)

## Phase 4 — AI Chatbot

- [x] `services/n8n.service.js` — POST to webhook, header auth, timeout, response validation
- [x] `POST /api/chat` — 502 / 503 / 504 mapping with the PRD fallback message
- [x] FR-005 Widget: floating button, window, bubbles, timestamps, typing indicator, Enter-to-send, auto-scroll, clear
- [x] Persistent session ID; new ID on clear; duplicate-send prevention
- [x] Quick actions (View Menu, Book a Table, Opening Hours, Bestsellers, Contact Us)
- [x] Safe rendering of all chat content (no HTML injection)
- [x] Automation API (`/api/automation/*`) protected by API key, sharing the reservation service
- [x] `docs/N8N_SETUP.md` + workflow template `docs/n8n-workflow.json`
- [x] `tests/chatbot.test.js` passing (15 tests against a stand-in n8n server: success, invalid response, timeout, unreachable, unconfigured)
- [ ] **Live n8n webhook configured and tested end-to-end** — requires an n8n instance and a chat-model credential. FR-007 (agent behaviour) can only be verified then. Checklist: [docs/N8N_SETUP.md](docs/N8N_SETUP.md#go-live-checklist-not-yet-performed).
- [ ] `docs/n8n-workflow.json` imported into a real n8n — the file is valid JSON but was written without an n8n instance to test against.

## Phase 5 — Administrative Dashboard

- [x] FR-008 Login, logout, session expiry, login rate limiting, protected routes, no public registration
- [x] CSRF protection on authenticated state-changing requests
- [x] FR-009 Dashboard statistics from the database
- [x] FR-010 Menu management (add, edit, price, category, image, availability, bestseller, featured, delete)
- [x] FR-011 Reservation management (list, search, filter, status transitions)
- [x] FR-012 Table management (add, edit, capacity, activate/deactivate, view reservations, guarded delete)
- [x] FR-013 Business settings
- [x] Admin UI (`login.html`, `admin.html`)
- [x] `tests/auth.test.js` passing (15 tests)

## Phase 6 — Testing and Deployment Preparation

- [x] Full automated suite green (61/61)
- [x] PRD §18 QA matrix walked through (table below)
- [x] Responsive check at 320 / 768 / 1280 px in headless Chrome
- [x] Security controls reviewed (PRD §15; summary in README)
- [x] `README.md`, `docs/API.md`, `docs/N8N_SETUP.md` complete
- [x] Backup / restore procedure documented and tested
- [x] Development completion report (below)
- [~] Accessibility — built to WCAG 2.2 AA practices (semantic HTML, labels, focus styles, live regions, contrast from the brand palette, reduced-motion support). **Not** audited with a screen reader or an automated accessibility checker.

---

## Technical decisions

1. **`node:sqlite` instead of `better-sqlite3`.** `better-sqlite3` v13 crashed with a segmentation fault on this machine's Node 22.13.1, and the previous major has no prebuilt binary (no C++ build tools installed). Node's built-in `node:sqlite` works, is synchronous and removes a native dependency. Trade-off: it is flagged *experimental* in Node 22 (the one startup warning is suppressed in `database/db.js`), and Node ≥ 22.13 is required.
2. **`PRAGMA synchronous = NORMAL` with WAL.** `FULL` measured ~340 ms per commit here; `NORMAL` < 1 ms. With WAL this cannot corrupt the database and survives application crashes; an OS crash or power cut could lose the last few commits.
3. **Booking atomicity.** All checks and the insert run in one `BEGIN IMMEDIATE` transaction. Verified with 12 simultaneous HTTP requests and with 4 separate OS processes competing for one table.
4. **Duplicate protection has two layers.** An optional idempotency key (unique column; replays return the original booking with HTTP 200), plus a rule that the same email cannot hold two active reservations starting at the same time.
5. **Extra column `menu_items.is_featured`.** FR-001 lists "Featured menu items" and "Bestselling products" as separate sections, but the PRD schema only has `is_bestseller`.
6. **Extra columns/tables:** `categories.sort_order` (menu order) and a `sessions` table (PRD §15 "persistent production session storage").
7. **Extra settings:** `auto_confirm_reservations` (gives the Pending status a real use: when off, online bookings wait for staff) and `data_retention_days` (PRD §15 "configurable customer data retention"; default 365, personal details are anonymised, the anonymous booking row is kept).
8. **Extra environment variables:** `N8N_WEBHOOK_AUTH_HEADER`, `SESSION_TTL_MINUTES`, `CORS_ALLOWED_ORIGINS`, `TRUST_PROXY`.
9. **Extra endpoints:** `GET /api/admin/session`, `DELETE /api/admin/tables/:id`, `GET /api/admin/tables/:id/reservations` (needed by FR-012). Extra files: `app.js`, `config.js`, `utils/`, `routes/system.js`, four more services, `scripts/backup.js`, `public/privacy.html`, `public/404.html`, `public/js/common.js|login.js|page.js`.
10. **Status rules.** Pending → Confirmed/Cancelled; Confirmed → Completed/No-show/Cancelled; the rest are final. Completed and No-show are refused before the reservation's start time.
11. **Table rules.** Capacity cannot drop below the largest upcoming party on that table. Deactivating keeps existing reservations. A table with any reservation history cannot be deleted (deactivate instead), because reservations reference it.
12. **Product images are set by path or URL**, not uploaded — avoids a file-upload dependency and its attack surface. Files go in `public/images/`.
13. **`RESERVATION_DURATION_MINUTES` seeds the setting once**; afterwards the value in Admin → Business Settings is the source of truth.
14. **Lucide icons are served from `node_modules`** at `/vendor/lucide.min.js` so the CSP can stay `script-src 'self'`. Lucide no longer ships brand logos, so social links use generic icons.
15. **n8n response shape.** `{ output, sessionId }` is required; a one-element array wrapping that object is also accepted because n8n's Respond to Webhook node can produce it.
16. **Chat history is kept in the browser's `localStorage`** (with the session ID) so a refresh restores the conversation; "Clear conversation" deletes both. Disclosed in the privacy notice.

## Change log

- **2026-12-09 — Reservation webhook.** On request, reservations made with the website form are now also sent to an n8n webhook (`N8N_RESERVATION_WEBHOOK_URL`, set in `.env` to the URL provided). It is sent by the backend after the booking is saved, so the URL is not exposed in the browser and a webhook failure cannot lose or block a booking. Two tests added (63/63 pass). **Delivery to the real webhook is not confirmed:** from the development environment, eight attempts produced seven connection timeouts/socket errors and one `HTTP 500` from the n8n server.

- **2026-12-09 — 10 tables, closed Sundays, spreadsheet record.** (1) Seed and live database now have 10 tables (4×2, 4×4, 1×6, 1×8 seats); the largest party is 8. (2) New setting `closed_days` (default Sunday, editable in Admin → Business Settings): bookings on a closed day are refused with `CLOSED_DAY` on the website and the automation API, the availability endpoints report `closed: true`, and the form shows the message as soon as a Sunday is picked. (3) The reservation webhook now carries every new booking (website and chatbot) and every staff status change, so n8n can keep one Google Sheet row per reservation; workflow template `docs/n8n-reservations-sheet.json`, guide in `docs/N8N_SETUP.md` §6. Availability is still decided by the database transaction, not the sheet. Six tests added or extended (67/67 pass). **Not verified:** the Google Sheets workflow (no n8n/Google access) and live delivery to the webhook (it timed out from the development shell).

- **2026-12-10 — Reliable delivery to the sheet.** Bookings were not reaching the sheet: the server's log showed `UND_ERR_CONNECT_TIMEOUT` — this computer cannot open a TCP connection to the n8n host (its IP address) while other sites, including railway.app, load normally and no proxy is set. That is a network-path problem outside the code. To stop losing rows meanwhile, reservation events now go through a persistent outbox (`webhook_outbox` table, `services/webhook-outbox.service.js`): queued before sending, retried with backoff for 7 days, delivered in order per reservation, delivered rows pruned after 7 days. New `npm run sheet:sync` (with `-- --all` to backfill); dashboard notice while events are pending. All 10 existing reservations were queued. Also fixed a logging bug where the event name field overwrote the log event (`"event":"reservation.created"` instead of `n8n.reservation_webhook_failed`). 69/69 tests pass. **Delivery to the live webhook is still unverified.**

- **2026-12-10 — Append-only sheet.** The n8n workflow was changed to Google Sheets *Append Row* with no validation node. Added `N8N_RESERVATION_WEBHOOK_EVENTS` (set to `created` in `.env`) so the website sends one event per new booking and no status changes, which would duplicate rows. `sheet:sync --all` now refuses to run in this mode unless `--yes` is added. 70/70 tests pass. All reservations were deleted on request (backup `backups/coffee-shop-20261210-020344.sqlite`).

- **2026-12-10 — Wait for n8n before confirming.** Reservation webhook moved to n8n Cloud (URL kept in `.env` only), which this network reaches without problems. New `N8N_RESERVATION_WEBHOOK_MODE=wait` (set in `.env`): website and chatbot bookings are confirmed only after n8n's Respond to Webhook node answers 2xx; on an error, timeout (`N8N_TIMEOUT_MS`) or unreachable host the new booking is deleted, freeing the table, and the client receives 503 `RESERVATION_NOT_RECORDED`. The form shows "Confirming your reservation…" while waiting. 73/73 tests pass. **Verified live:** one marked test booking went website → n8n Cloud → 200 in 4.5 s and the confirmation was returned; the booking was then deleted from the database (its sheet row `DB-HUAR53CP` must be removed by hand).

- **2026-12-10 — Calendar date picker.** The native date input (which cannot disable individual days) was replaced by a month calendar in the reservation form. Past days, closed days (Sundays) and days with no table for the chosen party size cannot be selected; changing the party size refreshes the calendar. The time list now shows only free start times (taken ones are removed, not greyed out). New endpoint `GET /api/availability/calendar`. Keyboard: arrow keys move between bookable days. Verified: 74/74 tests; headless Chrome 14/14 (Sundays, past and full days disabled; overlapping times removed for a party of 8 but kept for 2; booking via the calendar; 320 px layout).

- **2026-12-10 — One booking per customer per time.** Reported as "double booking": the same phone number held two overlapping reservations (3:00 and 3:30 PM, different names/emails, different tables). No table was ever double-booked. The duplicate rule (previously: same email *and* exact same start time) now refuses any new booking whose time overlaps an active reservation with the same email **or** phone number; phone numbers are compared digits-only with +63 → 0. Applies to website and chatbot. 76/76 tests pass.

- **2026-12-10 — Chatbot cancellation and live admin views.** New `POST /api/automation/reservations/cancel` (reference number + email required, same 404 for any mismatch; only upcoming Pending/Confirmed bookings; table freed at once; status change sent to the sheet). New n8n tool `cancel_reservation` (`docs/n8n-cancel-tool.json`) and a cancellation flow in the system message (lookup → show booking → explicit yes → cancel). Admin dashboard, reservations and tables views now refresh every 10 s and when the tab regains focus, redrawing only when data changed and never under an open dialog. 80/80 tests; headless check: a cancellation made outside the page appeared within 11.5 s without reload.

- **2026-12-10 — Chatbot can change bookings; warmer tone.** New `POST /api/automation/reservations/modify` (reference + email; new date/time/guests up to 8; all booking rules re-checked in one transaction; booking ignores its own slot when checking; keeps table when possible; failure leaves it unchanged; sends `reservation.updated` to the sheet; new event kind `updated` added to `N8N_RESERVATION_WEBHOOK_EVENTS`). New n8n tool `modify_reservation` (`docs/n8n-modify-tool.json`). System message rewritten with a stronger, explicit voice section (openers, banned stock phrases, warm closings) applied to every reply. 82/82 tests.

## Unresolved issues

1. **Live n8n integration is untested.** No n8n instance or model credential was available. The bridge is tested against a stand-in HTTP server only; the AI agent's behaviour (FR-007) and the workflow template are unverified. Per PRD §20 this item cannot be marked complete yet.
2. **No real photography.** PRD §6 asks for a photography-focused design. I do not have licensed photographs, so the site ships original SVG illustrations (six category images, hero, about). Replace via Admin → Menu Management (image field) and by swapping `public/images/hero.svg` / `about.svg`.
3. **Accessibility has not been formally audited** (see Phase 6).
4. **Rate limits are in memory and per process.** They reset on restart and would not be shared across multiple instances. Fine for the single-process deployment SQLite implies.
5. **Admin user management is command-line only.** One administrator is provisioned from the environment; there is no screen to add administrators or change a password (not required by the PRD; procedure in README).
6. **Chatbot lookups share one IP.** Lookup attempts made through the chatbot arrive from n8n's address, so they are limited by the automation limit (120/min) rather than the stricter per-customer lookup limit. The email + 8-character reference requirement still applies.
7. **The privacy notice is a template** and needs the operator's legal details and review.
8. **Not a git repository.** `.gitignore` is in place; run `git init` when ready. Nothing was committed.

## Required external configuration

| Item | Where | Needed for |
|---|---|---|
| n8n workflow + chat-model credential | n8n | Chatbot replies |
| `N8N_WEBHOOK_URL` | `.env` | Chatbot (currently empty → widget shows the fallback message) |
| `N8N_WEBHOOK_AUTH_TOKEN` ↔ n8n Header Auth credential | `.env` + n8n | Webhook authentication (a random value is already in `.env`) |
| `AUTOMATION_API_KEY` ↔ n8n Header Auth credential | `.env` + n8n | Agent tools (a random value is already in `.env`) |
| Network path n8n → this app | tunnel or deployment | Agent tools (cloud n8n cannot call `localhost`) |
| `SESSION_SECRET`, `NODE_ENV=production`, HTTPS, `TRUST_PROXY` | production host | Deployment |
| Real business details, menu, photos | Admin dashboard | Replacing sample data |

A local `.env` was generated during setup with random secrets and a random administrator password (`ADMIN_USERNAME=admin`). Read the password from `.env`, sign in, then remove `ADMIN_INITIAL_PASSWORD` from the file.

---

## Verification log

All entries are from 2026-12-09 on Windows 11, Node 22.13.1.

- **Phase 1:** booted `node server.js` on a fresh temporary database — schema applied; seed inserted 6 categories, 26 menu items, 6 tables, settings; `GET /api/health` → 200 with the standard envelope; unknown API route → JSON 404; malformed JSON → 400 `INVALID_JSON`; `PRAGMA foreign_keys` = 1 and an orphan insert was rejected; CSP and other security headers present.
- **Phases 2–5, automated:** `npm test` → **61 tests, 61 passed, 0 failed** (6.3 s). menu 13 · reservation 18 · chatbot 15 · auth 15.
  - One failure occurred on the first full run: a mistake in a test (it wrote an end time earlier than the start time, which the schema's CHECK constraint correctly refused). The test was corrected; no application change was needed.
- **Phases 2–5, browser:** scripted headless Chrome session against a running server with a stand-in n8n → **56 checks, 56 passed**. Covered: homepage at 320/768/1280 px (no horizontal overflow, cards loaded from the API, icons rendered, sticky header, mobile nav), category filter, search, empty state, form validation, slot loading, booking with a triple submit (one reservation), booked slot disabled, lookup right/wrong email, chat open/send/reply/typing indicator/timestamps, HTML in chat shown as text, session ID kept on refresh and replaced on clear, quick action, fallback when n8n stops, full-screen chat on mobile, admin redirect, wrong and right login, dashboard figures, cancel reservation → slot free, add product, invalid product rejected, mark sold out → public API, tables list, settings save and validation, logout, no console errors or CSP violations. Screenshots were reviewed by eye.
  - First run: 54/55. The one failure was a timing error in the check script (it sampled the grid before a filter reload finished); the check was tightened and passed. The walkthrough also exposed a real gap — the admin page ignored hash-only URL changes — which was fixed (`hashchange` handler) and is now covered by a check.
- **Real database:** started the server on `database/coffee-shop.sqlite`; homepage and `/api/menu` answered in ~10 ms, a reservation was created in ~14 ms.
- **Backup / restore drill:** `npm run backup` while the server was running → 104 KB snapshot; opened the copy as a database → reservation and 26 menu items present, `PRAGMA integrity_check` = ok. Drill data and the snapshot were then removed.
- **Dependencies:** `npm audit --omit=dev` → 0 vulnerabilities.

### PRD §18 QA matrix

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| QA-001 | Open homepage | Pass | browser |
| QA-002 | Search menu item | Pass | test + browser |
| QA-003 | Filter category | Pass | test + browser |
| QA-004 | Mark product sold out | Pass | test + browser |
| QA-005 | Create valid reservation | Pass | test + browser |
| QA-006 | Select past date | Pass | test |
| QA-007 | Reserve unavailable table | Pass | test + browser |
| QA-008 | Submit overlapping bookings | Pass | test |
| QA-009 | Submit simultaneous bookings | Pass | test (12 concurrent requests; 4 processes) |
| QA-010 | Submit identical request twice | Pass | test + browser |
| QA-011 | Cancel reservation | Pass | test + browser |
| QA-012 | Retrieve valid reservation | Pass | test + browser |
| QA-013 | Lookup with incorrect email | Pass | test + browser |
| QA-014 | Send chatbot message | Pass against stand-in n8n · **not run against real n8n** | test + browser |
| QA-015 | Receive chatbot response | Pass against stand-in n8n · **not run against real n8n** | test + browser |
| QA-016 | Disconnect n8n | Pass | test + browser |
| QA-017 | Refresh chatbot session | Pass | browser |
| QA-018 | Clear chat | Pass | browser |
| QA-019 | Login with valid credentials | Pass | test + browser |
| QA-020 | Access admin without login | Pass | test + browser |
| QA-021 | Send SQL injection payload | Pass | test (menu, reservation, lookup, login) |
| QA-022 | Send malicious HTML in chat | Pass | test + browser |
| QA-023 | Open mobile viewport | Pass | browser (320 px) |
| QA-024 | AI attempts unauthorized action | Pass at the API boundary (automation key gets 401 on every admin route) · agent's own refusal **not tested** | test |
| QA-025 | Reserve beyond closing time | Pass | test |

---

## Development completion report

**Delivered:** responsive customer website, dynamic menu with search and filters, reservation system with live availability and lookup, Brew Assistant chat widget and n8n bridge, automation API for the agent, admin dashboard (reservations, menu, tables, settings), SQLite schema and seed data, 61 automated tests, README, API reference, n8n setup guide and workflow template, backup script.

**Definition of Done (PRD §20):**

| Criterion | State |
|---|---|
| All Must Have functional requirements implemented | Yes in this codebase, except that FR-007 lives in n8n and is specified but not built or tested there |
| Website runs using Node.js | Yes |
| Database initialises correctly | Yes |
| Menu information is dynamic | Yes |
| Reservations are stored and validated | Yes |
| Overlapping reservations are prevented | Yes |
| Chatbot communicates with a configured n8n workflow | **Not verified** — works against a stand-in server; needs a real webhook |
| Admin dashboard functional and protected | Yes |
| All critical test cases pass | Yes for everything testable without n8n |
| No known critical security vulnerabilities | None known |
| Environment configuration documented | Yes |
| README, API.md, N8N_SETUP.md complete | Yes |
| Sample business information replaceable | Yes |
| Deployment requirements documented | Yes |

**Next steps:** (1) build the n8n workflow from `docs/N8N_SETUP.md`, set `N8N_WEBHOOK_URL`, run the go-live checklist; (2) replace sample business details, menu and images; (3) have the privacy notice reviewed; (4) run an accessibility audit; (5) deploy behind HTTPS with the production settings in the README.
