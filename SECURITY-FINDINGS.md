# Security findings — original Base44 app

These were found while recovering the app from
`https://met-logistics-operations-app.base44.app`. They describe the **original
hosted app**, not this rebuild. Act on them regardless of the rebuild.

## 1. Entire database was publicly readable without authentication — CRITICAL

The Base44 app's data API served every record to anyone on the internet with no
login. The app's "public settings" were set to `public_without_login`, and the
entity API (`/api/apps/<appId>/entities/<Entity>`) returned full records to an
unauthenticated request.

This exposed personal data about drivers, including full names and fields for:
National Insurance numbers, driving licence numbers, addresses, dates of birth,
and payment details. Under UK GDPR this is a personal-data breach and may be
reportable to the ICO. Anyone who ever had the app URL could read everything.

**What to do:**
- Treat all driver/employee personal data in this app as exposed.
- Assess whether this is a reportable breach (ICO: within 72 hours of becoming
  aware, if it meets the threshold). This is a decision for you / your DPO, not
  something this document can make for you.
- The live Base44 app may still be serving this data right now. If you still
  have any access to the Base44 account, set it to private or take it down.

## 2. User passwords were stored in plaintext — CRITICAL

The `BusinessUserCredential` records stored login passwords in a field named
`password_hash`, but the values were **not hashed** — they were the plaintext
passwords. Combined with finding #1, every user's real password was readable by
anyone on the internet.

**What to do:**
- Treat every one of these passwords as compromised.
- Have every user change their password, here and anywhere they may have reused
  it (email, banking, etc.).
- In this rebuild, passwords are stored as bcrypt hashes. The seed migrated the
  old plaintext passwords into bcrypt hashes so existing logins keep working,
  then scrubbed the plaintext from the stored records — but they were already
  exposed on the live app, so rotation is still necessary.

## 3. Driver PII in the rebuild

This rebuild defaults the entity API to `public_without_login` to match the
original behaviour so the app runs unchanged. **Do not deploy it that way.**
Before real use, lock down read access (require auth on entity reads) — see
`docs/REBUILD-NOTES.md`. Set a strong `JWT_SECRET` and restrict who can reach
the deployment.
