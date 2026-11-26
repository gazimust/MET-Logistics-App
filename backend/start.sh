#!/bin/sh
set -e
# Seed only if the database is empty (safe to run on every deploy).
node scripts/seed.js --if-empty || echo "seed step skipped/failed (continuing to start server)"
exec node src/index.js
