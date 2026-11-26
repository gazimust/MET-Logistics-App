# Server functions — recovery status

The original app had ~38 server-side functions. Their **source code ran on
Base44's servers and was never sent to the browser**, so none of it could be
recovered from the compiled frontend. What follows is reconstructed from each
function's name, the arguments the frontend passes it, and the shape of the
stored data.

Legend: ✅ reconstructed & working · 🟡 partial/best-effort · ⛔ stub (needs a
real rebuild with your business rules / an external API key)

## Authentication & accounts
| Function | Status | Notes |
|---|---|---|
| `businessUserLogin` | ✅ | email+password → session (bcrypt). |
| `driverLogin` | ✅ | checks `DriverCredential`. |
| `changeBusinessUserPassword` | ✅ | |
| `resetBusinessUserPassword` | ✅ | token-based. |
| `createDriverCredential` | ✅ | creates portal login for a driver. |
| `simpleResetPassword` | ✅ | resets a driver password. |

## Driver portal & data
| Function | Status | Notes |
|---|---|---|
| `getDriverPortalData` | ✅ | aggregates a driver's performance/payments/docs/training. |
| `completeOnboarding` | ✅ | marks a driver onboarded. |
| `submitTrainingRecord` | ✅ | writes `TrainingTracker`. |
| `saveInspection` | ✅ | writes `Inspection`. |
| `uploadDriverDocument` | ✅ | writes `DriverDocument`. |
| `uploadImages` | 🟡 | returns the URLs passed in; real upload goes via `Core.UploadFile`. |

## Weekly reports (CRUD)
| Function | Status | Notes |
|---|---|---|
| `listWeeklyReports` / `getWeeklyReport` / `updateWeeklyReport` / `deleteWeeklyReport` | 🟡 | generic CRUD over a `WeeklyReport` entity; original may have computed fields. |

## Email
| Function | Status | Notes |
|---|---|---|
| `sendTransactionalEmail` | ✅ | needs `SMTP_*` env vars; logs if unconfigured. |
| `sendMaintenanceNotifications` | 🟡 | finds vehicles with maintenance due in 30 days; emails if configured. |

## LLM-backed (need `ANTHROPIC_API_KEY`)
| Function | Status | Notes |
|---|---|---|
| `generateDriverCoaching` | 🟡 | prompts the model from recent performance. Prompt is reconstructed, not original. |
| `generateMaintenancePredictions` / `generateMaintenanceSchedule` | 🟡 | model-based prediction per vehicle. |
| `processTrafficViolationsFromText` / `processTrafficViolations` | 🟡 | model extracts violations from pasted text → `TrafficViolation`. |
| `autoMatchUnknownDrivers` | 🟡 | matches performance rows to drivers by normalised name. |
| `recalculateWeekScores` | 🟡 | **weighting unknown** — currently a mean of component scores. |

## ⛔ Stubs — NOT recoverable, need a real rebuild
These return `{ not_implemented: true, needs: "..." }` so the UI degrades
gracefully instead of crashing. Each needs your business rules and/or the exact
input file formats (for the parsers) or an external API + key.

**Report ingestion (parse uploaded CSV/XLSX → performance records):**
`processDSCReport`, `processDNRReport`, `processDWCReport`,
`processDWCDetailedReport`, `processWeeklyCsvs`, `processWeeklyFiles`,
`processRosterFile`, `processDriverMappingFile`, `testParseDSCConcessions`.
→ The raw uploaded source files are preserved in `backend/data/files/` and can
be used to reverse-engineer the exact parsing rules.

**Scoring / reporting:** `calculateDriverScores`, `generateReport`.
→ The scoring formula (how DSC/DNR/DWC combine into the weekly/overall score)
is the key unknown. The computed results are in the data, so the formula can be
inferred by fitting the stored component scores to the stored overall scores.

**PDF generation:** `generateDriverScorecardPdf`, `generateDSCScorecardPdf`,
`generateDWCScorecardPdf`, `generateCombinedScorecardPdf`.
→ Need the original layouts; rebuild with a PDF lib (e.g. pdf-lib / puppeteer).

**External APIs (need endpoints + keys):** `motApi` (DVLA/DVSA MOT history),
`geocodePostcodes`, `optimizeRoute`, `sendMotReminders`, `scheduledMotReminders`.

**Computer-vision damage detection (external service):**
`analyzeVehicleDamage`, `runDamageDetectionMonk`, `runDamageDetectionUltra`.

## How to rebuild one
Implement it in `backend/src/functions.js` (replace the stub entry). Return the
payload **flat** as the HTTP body — the frontend's functions client reads it as
`response.data`. Use the `all()/find()/getOne()/save()` helpers for entity
access. While the original Base44 app is still live you can also call its
function endpoint with known inputs and record the outputs to reverse-engineer
behaviour.
