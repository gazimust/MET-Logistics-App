# Ops Automation panel (insurance claims & PCNs)

A clean add-on admin at **`/ops`** (separate from the main minified app, same
backend + database + login). It ingests insurance claims and penalty charge
notices from email or a scanned image/PDF, extracts the details with AI, and
matches each to the driver who had the vehicle on the incident date using
`VehicleAssignmentHistory`.

## What it does
- **Email ingestion** — polls a connected Gmail inbox for new mail, decides if
  each message is an insurance claim or a PCN, extracts reference / vehicle reg
  / date / location / description / amount from the body **and attachments**
  (images + PDFs), and files it.
- **Driver matching** — for the vehicle reg + incident date, finds the active
  assignment in `VehicleAssignmentHistory` and attaches that driver. Unmatched
  items are flagged so you can assign manually.
- **Insurance claims** → new `InsuranceClaim` records, shown in the panel.
- **PCNs** → `TrafficViolation` records (the app's existing entity), so they
  also appear on the main app's Traffic Violations page.
- **Physical scan** — upload a photo/PDF of a PCN or claim letter; Claude reads
  it and files it the same way.
- **Test tools** — "Send test email → inbox" sends a synthetic claim/PCN to the
  connected inbox so you can watch the whole pipeline run live; "Quick test (no
  email)" creates a record immediately to check matching.

## Required configuration (set as Railway variables)
| Variable | Purpose |
|---|---|
| `IMAP_USER` | The Gmail address to watch (e.g. claims@…). |
| `IMAP_PASSWORD` | A Gmail **App Password** (16 chars; requires 2-Step Verification). Used for IMAP + SMTP. |
| `ANTHROPIC_API_KEY` | Enables AI extraction (email parsing + scan). |
| `EMAIL_POLL_MS` | Optional. Inbox poll interval in ms (default 120000). |

Defaults assume Gmail (`imap.gmail.com:993`, `smtp.gmail.com:465`). Override
with `IMAP_HOST`/`IMAP_PORT`/`SMTP_HOST`/`SMTP_PORT` for another provider.
Without these, the panel still loads and "Quick test" + matching work; email
and scan need the key.

## How matching works
`VehicleAssignmentHistory` is an event log (`vehicle_registration`,
`driver_id`, `assigned_at`, `action_type`). The driver for a reg on date D is
the most recent `assigned` event at/before D, unless a later unassign supersedes
it. Falls back to the `Vehicle` record's current assignment.

## API (all under `/api/ops`, require login via `businessUserLogin`)
`GET /status` · `GET /claims` · `GET /pcns` · `GET /unprocessed` ·
`POST /poll` · `POST /test-email` · `POST /test-ingest` · `POST /scan` ·
`POST /:entity/:id/match` · `POST /:entity/:id/status`
