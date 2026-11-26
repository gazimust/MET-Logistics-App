# MET Logistics Operations App — recovered from Base44

A self-hosted recovery of the MET Logistics operations & driver-portal app that
was hosted on Base44 (`met-logistics-operations-app.base44.app`). It restores
the original frontend, all exported data, and a replacement backend that
implements Base44's API so the original UI runs unchanged.

> ⚠️ **Read [`SECURITY-FINDINGS.md`](SECURITY-FINDINGS.md) first.** The original
> app exposed all data publicly and stored passwords in plaintext. Rotate
> credentials and lock down access before real use.

## What this is

| Part | Source | State |
|---|---|---|
| **Frontend** (`frontend/`) | The compiled production bundle, repatched to call this backend at the same origin. | Exact original UI. Not de-minified source. |
| **Data** (`backend/data/`) | Exported live from the Base44 API: 25 populated entities, ~5,065 records. | Complete at time of export. |
| **Uploaded files** (`backend/data/files/`) | The raw weekly CSV uploads + logo, pulled from Base44 storage. | 17 files. |
| **Schema** (`schema/entities.json`) | Inferred from the exported data. | Field types + enum candidates. |
| **Backend** (`backend/`) | New Node/Express + Postgres implementation of Base44's API contract. | Entities, auth, integrations, and functions — see below. |

### Backend coverage
- **Entities** — full list / filter (Mongo-style `q`) / sort / pagination / get
  / create / update / delete / bulk. ✅
- **Auth** — email+password login, session, register, password reset/change,
  driver login. Passwords bcrypt-hashed. ✅
- **Integrations** — `Core.InvokeLLM` (via Anthropic), `Core.UploadFile` /
  `UploadPrivateFile` (to disk/volume). ✅
- **Functions** — ~38 server functions. Auth + simple data ones are
  reconstructed and working; report-parsing, scoring, PDF, and external-API
  functions are **stubs that need a real rebuild**. Full status in
  [`docs/FUNCTIONS.md`](docs/FUNCTIONS.md).

**The one thing that could not be recovered:** the server-side logic of the
heavy functions (how weekly CSVs are parsed, how driver scores are computed,
how scorecard PDFs are laid out, the external MOT/geocode/routing/damage-
detection calls). That code only ever existed on Base44's servers. See
`docs/FUNCTIONS.md` for what each needs and how to rebuild it.

## Run locally
```bash
# 1. A Postgres database, then:
cd backend
cp .env.example .env         # set DATABASE_URL and JWT_SECRET
npm install
npm run seed                 # loads backend/data/*.json into Postgres
npm start                    # serves API + frontend on http://localhost:8080
```

## Deploy to Railway
1. Create a new Railway project from this repo (it builds from the `Dockerfile`).
2. Add the **Postgres** plugin — it sets `DATABASE_URL` automatically.
3. Set variables: `JWT_SECRET` (required), and optionally `ANTHROPIC_API_KEY`
   and `SMTP_*` to enable the LLM/email functions.
4. Deploy. On first boot the app seeds the database from `backend/data/` (only
   if empty) and starts. Health check: `/healthz`.

## Project layout
```
frontend/            recovered compiled UI (index.html, assets/, manifest.json)
backend/
  src/               index.js, db.js, auth.js, entities.js, functions.js, query.js, integrations.js
  scripts/seed.js    loads data/ into Postgres (idempotent: seeds only if empty)
  data/              exported records (*.json) + files/ (uploaded CSVs, logo)
schema/entities.json inferred entity schemas
docs/                FUNCTIONS.md (function status), REBUILD-NOTES.md
Dockerfile, railway.json
```

See [`docs/REBUILD-NOTES.md`](docs/REBUILD-NOTES.md) for how the recovery was
done and the known limitations.
