# API reference — The Daily Brew Café

Base URL: `http://localhost:3000` (development).

## Conventions

- Request bodies are JSON (`Content-Type: application/json`); maximum 20 KB.
- Dates are `YYYY-MM-DD` and times are 24-hour `HH:MM`, both in the shop timezone (Asia/Manila).
- Money is returned as integer `priceCentavos` plus a display string `priceFormatted` (`₱160.00`).

Success:

```json
{ "success": true, "message": "Request completed successfully", "data": {} }
```

Error:

```json
{
  "success": false,
  "message": "Please correct the highlighted fields.",
  "error": { "code": "VALIDATION_ERROR", "fields": { "email": "Email address is not a valid email address." } }
}
```

`error.fields` is present for validation problems; `error.requestId` is present on 5xx responses and matches the server log.

| Status | Meaning | Typical `error.code` |
|---|---|---|
| 200 | OK | — |
| 201 | Created | — |
| 400 | Invalid request | `CLOSED_DAY`, `VALIDATION_ERROR`, `INVALID_JSON`, `INVALID_CONTENT_TYPE`, `PAST_DATETIME`, `OUTSIDE_OPERATING_HOURS`, `EXCEEDS_CLOSING_TIME`, `PARTY_TOO_LARGE` |
| 401 | Not authenticated | `UNAUTHORIZED`, `INVALID_CREDENTIALS`, `INVALID_API_KEY` |
| 403 | Forbidden | `CSRF_TOKEN_INVALID` |
| 404 | Not found | `NOT_FOUND`, `RESERVATION_NOT_FOUND` |
| 409 | Conflict | `NO_TABLE_AVAILABLE`, `DUPLICATE_RESERVATION`, `IDEMPOTENCY_KEY_REUSED`, `INVALID_STATUS_TRANSITION`, `TABLE_NUMBER_TAKEN`, `CAPACITY_BELOW_EXISTING_RESERVATION`, `TABLE_HAS_UPCOMING_RESERVATIONS`, `TABLE_HAS_RESERVATION_HISTORY` |
| 413 | Body too large | `PAYLOAD_TOO_LARGE` |
| 429 | Rate limited | `RATE_LIMITED` |
| 500 | Server error | `INTERNAL_ERROR` |
| 502 | n8n answered badly | `CHAT_UPSTREAM_ERROR`, `CHAT_INVALID_RESPONSE` |
| 503 | Service unavailable | `RESERVATION_NOT_RECORDED` (wait mode: n8n did not confirm, nothing was booked), `CHAT_NOT_CONFIGURED`, `CHAT_UNAVAILABLE`, `DATABASE_UNAVAILABLE` |
| 504 | n8n timed out | `CHAT_TIMEOUT` |

---

## Public API

### GET /api/health

```json
{ "status": "ok", "database": "ok", "uptimeSeconds": 12, "timestamp": "2026-12-09T13:00:00.000Z" }
```

### GET /api/business-info

Name, tagline, description, address, phone, email, `openingTime`, `closingTime`, `hoursLabel`, `reservationDurationMinutes`, `timezone`, `currency`, `social { facebook, instagram, tiktok }`, `maxPartySize`, `closedDays` (weekday numbers), `closedDaysLabel`.

### GET /api/categories

`{ "categories": [ { "id": 1, "name": "Hot Coffee", "itemCount": 6 } ] }`

### GET /api/menu

| Query | Description |
|---|---|
| `category` | Category id or exact name |
| `search` | Text matched against name and description |
| `bestseller`, `featured`, `available` | `true` to filter |

```json
{
  "items": [
    {
      "id": 4, "name": "Café Latte", "description": "Smooth espresso with steamed milk…",
      "priceCentavos": 16000, "priceFormatted": "₱160.00", "currency": "PHP",
      "category": { "id": 1, "name": "Hot Coffee" },
      "imageUrl": "/images/menu/hot-coffee.svg",
      "isAvailable": true, "isBestseller": true, "isFeatured": true,
      "status": "available", "updatedAt": "2026-12-09T13:00:00.000Z"
    }
  ],
  "count": 1
}
```

`status` is `available` or `sold_out`.

### GET /api/menu/:id

`{ "item": { … } }` — 404 when the product does not exist.

### GET /api/availability

| Query | Required | Description |
|---|---|---|
| `date` | yes | `YYYY-MM-DD` |
| `guests` | yes | 1 – largest active table |
| `time` | no | `HH:MM` |

With `time` — one slot:

```json
{ "date": "2026-12-20", "time": "18:00", "endTime": "19:30", "guests": 4, "durationMinutes": 90,
  "available": true, "availableTables": 2, "message": "A table for 4 is available on 2026-12-20 at 6:00 PM." }
```

On a closed day (Sundays by default) both forms answer 200 with `"closed": true`, `"available": false` / `"slots": []` and a `message`; `POST /api/reservations` answers 400 `CLOSED_DAY`.

Without `time` — every start time of the day (30-minute steps):

```json
{ "date": "2026-12-20", "guests": 4, "durationMinutes": 90, "openingTime": "08:00", "closingTime": "22:00",
  "availableCount": 26, "slots": [ { "time": "08:00", "label": "8:00 AM", "available": true } ] }
```

### GET /api/availability/calendar

Query: `from`, `to` (YYYY-MM-DD, at most 62 days), `guests`. Returns one entry per day — `status` is `past`, `closed` (closed weekday), `full` (no start time has a table for this party size) or `available` — plus `availableSlots`. Used by the reservation calendar; also available as `/api/automation/availability/calendar`.

```json
{ "from": "2026-12-10", "to": "2026-12-31", "guests": 2,
  "days": [ { "date": "2026-12-12", "status": "full", "availableSlots": 0 }, { "date": "2026-12-13", "status": "closed", "availableSlots": 0 } ] }
```

### POST /api/reservations

Rate limit: 20 per hour per IP.

| Field | Required | Rules |
|---|---|---|
| `firstName`, `lastName` | yes | Letters, spaces, hyphens, apostrophes; ≤ 60 |
| `email` | yes | Valid address |
| `phone` | yes | 7–20 characters, at least 7 digits |
| `date`, `time` | yes | Not in the past; starts at/after opening; ends at/before closing |
| `guests` | yes | 1 – largest active table |
| `specialRequests` | no | ≤ 500 characters |
| `idempotencyKey` | no | 8–128 characters `[A-Za-z0-9_.:-]`; may be sent as an `Idempotency-Key` header instead |

**201** — created:

```json
{
  "success": true,
  "message": "Your reservation is confirmed.",
  "data": { "reservation": {
    "referenceNumber": "DB-7KQ2M9XA", "customerName": "Maria Santos",
    "date": "2026-12-20", "time": "18:00", "endTime": "19:30", "guests": 4,
    "status": "confirmed", "statusLabel": "Confirmed", "tableNumber": "Table 03" } }
}
```

**200** — the same idempotency key was already used for the same booking; the original reservation is returned with `"duplicateRequest": true`.
**409** — `NO_TABLE_AVAILABLE`, `DUPLICATE_RESERVATION` (the same email address or phone number already has an active reservation overlapping this time) or `IDEMPOTENCY_KEY_REUSED` (key used for a different booking).

**Reservation webhook.** If `N8N_RESERVATION_WEBHOOK_URL` is set, the server sends each newly created reservation (website or chatbot; `event: reservation.created`) and each staff status change (`event: reservation.status_changed`) to that URL after saving it (`POST`, JSON, plus an `updatedAt` field). The customer's response is not delayed, and a failing webhook does not affect the booking (see the `n8n.reservation_webhook_*` log lines). Replayed idempotent requests are not forwarded again.

```json
{ "event": "reservation.created", "referenceNumber": "DB-7KQ2M9XA", "firstName": "Maria", "lastName": "Santos",
  "customerName": "Maria Santos", "email": "maria@example.com", "phone": "+63 917 555 0100",
  "date": "2026-12-20", "time": "18:00", "endTime": "19:30", "guests": 4, "specialRequests": "",
  "status": "confirmed", "statusLabel": "Confirmed", "tableNumber": "Table 03", "source": "website",
  "startAt": "2026-12-20T10:00:00.000Z", "endAt": "2026-12-20T11:30:00.000Z",
  "createdAt": "2026-12-09T13:00:00.000Z", "timezone": "Asia/Manila" }
```

The status is `confirmed` unless staff have switched Business Settings to manual confirmation, in which case it is `pending`.

### POST /api/reservations/lookup

Rate limit: 10 per 15 minutes per IP. Body: `{ "referenceNumber": "DB-7KQ2M9XA", "email": "maria@example.com" }`.

Returns `{ "reservation": { … } }` with the same fields as above. Any mismatch returns the same 404 `RESERVATION_NOT_FOUND`, whether or not the reference exists.

### POST /api/chat

Rate limit: 20 per minute per IP. Body:

```json
{ "sessionId": "b6f0c1de-7d0a-4a55-9d7a-2f8a3c1e9f10", "message": "What time do you open?" }
```

`sessionId`: 8–64 characters `[A-Za-z0-9_-]`. `message`: 1–1000 characters.

**200** — `{ "output": "We are open daily from 8:00 AM to 10:00 PM.", "sessionId": "…" }`

**502 / 503 / 504** — `message` is always `Our assistant is temporarily unavailable. Please try again or use our reservation form.`

---

## Automation API (for n8n)

Every request needs `X-API-Key: <AUTOMATION_API_KEY>` (or `Authorization: Bearer <key>`); otherwise 401 `INVALID_API_KEY`. Rate limit: 120 per minute.

| Method | Endpoint | Notes |
|---|---|---|
| GET | `/api/automation/menu` | Same filters as `/api/menu`. Items: `id, name, description, category, price, priceCentavos, available, bestseller` |
| GET | `/api/automation/availability` | Identical to `/api/availability` |
| POST | `/api/automation/reservations` | Identical body, rules and responses to `/api/reservations`; stored with `source = chatbot`. Always send an idempotency key |
| POST | `/api/automation/reservations/lookup` | Identical to the public lookup |
| POST | `/api/automation/reservations/cancel` | Customer cancellation. Body `referenceNumber` + `email` (both must match, otherwise 404 `RESERVATION_NOT_FOUND`). Only Pending/Confirmed bookings that have not started (409 `ALREADY_CANCELLED`, `NOT_CANCELLABLE`, `RESERVATION_STARTED`). Sends a `reservation.status_changed` event to the sheet webhook |
| POST | `/api/automation/reservations/modify` | Customer change of `newDate` (YYYY-MM-DD), `newTime` (HH:MM) and/or `newGuests` (1–8). Body also needs `referenceNumber` + `email`. Same rules as a new booking (hours, closed days, past, party size, same-customer overlap, a free table for the whole new slot); keeps the reference number, keeps the table when possible. 409 `NO_TABLE_AVAILABLE` leaves the booking unchanged. Sends `reservation.updated` to the sheet webhook |
| GET | `/api/automation/business-info` | Identical to `/api/business-info` (without `maxPartySize`) |

No automation endpoint can read other customers' data or perform an administrative action.

---

## Admin API

Authentication is a session cookie obtained from `POST /api/admin/login`. Every `POST`, `PATCH` and `DELETE` (except login) must also send `X-CSRF-Token: <csrfToken>`.

### POST /api/admin/login

Body `{ "username": "admin", "password": "…" }` (`username` may be the email). Rate limit: 5 failed attempts per 15 minutes per IP.
**200** — sets the session cookie; `{ "admin": { "username", "email" }, "csrfToken": "…" }`. **401** `INVALID_CREDENTIALS`.

### GET /api/admin/session

Current administrator and CSRF token. 401 when not signed in.

### POST /api/admin/logout

Destroys the session.

### GET /api/admin/dashboard

```json
{
  "statistics": {
    "generatedAt": "…", "today": "2026-12-09",
    "totalReservations": 42, "todaysReservations": 5, "upcomingReservations": 12,
    "pendingReservations": 0, "confirmedReservations": 14, "cancelledReservations": 3,
    "availableTables": 4, "activeTables": 6, "totalMenuItems": 26, "soldOutProducts": 1
  },
  "upcoming": [ { "…": "next 8 reservations" } ]
}
```

### GET /api/admin/reservations

Query: `search` (name, email, phone or reference), `date`, `status` (`pending|confirmed|completed|cancelled|no_show`), `scope=upcoming`, `tableId`, `page`, `pageSize` (≤ 100).

Returns `reservations[]` (customer fields plus `id, firstName, lastName, email, phone, tableId, specialRequests, source, startAt, endAt, createdAt, updatedAt, allowedTransitions`), `pagination { page, pageSize, total, totalPages }` and `statuses[]`.

### PATCH /api/admin/reservations/:id

Body `{ "status": "cancelled" }`.

| From | Allowed |
|---|---|
| Pending | Confirmed, Cancelled |
| Confirmed | Completed*, No-show*, Cancelled |
| Completed, Cancelled, No-show | — (final) |

\* only once the reservation's start time has passed. Anything else → 409 `INVALID_STATUS_TRANSITION`.

### Menu

| Method | Endpoint | Body |
|---|---|---|
| POST | `/api/admin/menu` | `name`, `description`, `price` (pesos, e.g. `"185.50"`) or `priceCentavos`, `categoryId`; optional `imageUrl`, `isAvailable`, `isBestseller`, `isFeatured` |
| PATCH | `/api/admin/menu/:id` | Any subset of the above |
| DELETE | `/api/admin/menu/:id` | — |

`imageUrl` must be a path under `/images/` or an `https://` URL. Use `GET /api/menu` to list.

### Tables

| Method | Endpoint | Notes |
|---|---|---|
| GET | `/api/admin/tables` | `id, tableNumber, capacity, isActive, upcomingReservations` |
| POST | `/api/admin/tables` | `tableNumber` (unique), `capacity` (1–50), optional `isActive` |
| PATCH | `/api/admin/tables/:id` | Any subset. Capacity cannot go below the largest upcoming party on that table (409) |
| DELETE | `/api/admin/tables/:id` | 409 while the table has upcoming reservations or any reservation history |
| GET | `/api/admin/tables/:id/reservations` | Upcoming reservations assigned to the table |

### Settings

`GET /api/admin/settings` → `{ "settings": { … } }`. `PATCH /api/admin/settings` accepts any subset of:

`shop_name`, `tagline`, `description`, `address`, `phone`, `email`, `opening_time`, `closing_time`, `reservation_duration_minutes` (15–480), `auto_confirm_reservations` (boolean), `closed_days` (weekday numbers, `0` = Sunday … `6` = Saturday, comma-separated; empty = open every day), `data_retention_days` (0–3650, 0 = keep), `facebook_url`, `instagram_url`, `tiktok_url` (https only, may be empty).

Closing time must be later than opening time, and the reservation duration must fit between them.
