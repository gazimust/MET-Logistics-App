# Rebuild notes

## How the recovery was done
1. **Frontend**: fetched the live `index.html` + the compiled JS/CSS bundle. The
   app is a React/Vite build. No source maps were published, so this is the
   compiled bundle, not de-minified source. The bundle was repatched so every
   API client targets this backend at the same origin (`/api`) instead of
   `base44.app`.
2. **API contract**: extracted from the embedded Base44 SDK in the bundle —
   endpoint paths, the entity `list/filter/get/create/update/delete/bulk`
   surface, the `q` filter format, auth endpoints, and the function/integration
   routes. The backend reimplements these exactly.
3. **Data**: exported from the live entity API (which required no auth — see
   `SECURITY-FINDINGS.md`), paginated per entity.
4. **Schema**: inferred from the exported records (`schema/entities.json`).
5. **Backend**: new Node/Express + Postgres. Entities are stored as JSONB
   documents in a generic `records` table keyed by `(entity, id)`; filtering is
   evaluated in memory (datasets are ≤~1k rows/entity).

## Known limitations
- **Not original source.** The frontend is the production bundle. To change the
  UI you either edit the compiled bundle (hard) or rebuild the React source from
  it (a separate project).
- **Heavy server functions are stubs.** See `docs/FUNCTIONS.md`. The report
  parsers, scoring engine, PDF generators, and external-API calls need a real
  rebuild with your business rules / API keys.
- **`recalculateWeekScores` uses an unknown weighting** (currently a simple mean
  of component scores). The real formula can likely be inferred by fitting the
  stored component scores against the stored overall scores.
- **Entity reads are public by default** (to match original behaviour). Lock
  this down before real use.

## Recommended hardening before production
1. Require auth on entity reads/writes. In `backend/src/entities.js`, add
   `requireAuth` (from `auth.js`) to the routes, and decide per-entity what the
   driver portal may read.
2. Set `PUBLIC_SETTINGS=private` (env) so the public-settings endpoint doesn't
   advertise open access.
3. Strong `JWT_SECRET`; rotate all user passwords (they were exposed).
4. Put the deployment behind your own access controls / allowed users.

## Reconstructing the scoring engine (highest-value next step)
The component scores (`DriverDSCPerformance`, `DriverDNRPerformance`,
`DriverDWCPerformance`) and the resulting `WeeklyPerformanceData.overall_score`
are all in the data. Fit the components to the overall score (per week) to
recover the weighting, then implement it in `calculateDriverScores` /
`recalculateWeekScores`. The raw weekly upload files in `backend/data/files/`
show the exact input format the parsers consumed.
