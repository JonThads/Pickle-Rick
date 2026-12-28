# Rotating secrets (PR-55, NFR-03)

Written 2026-12-28. Follow this when a secret may have leaked, a person with access leaves, or a
scheduled rotation is due. The local-only values in `docker-compose.yml` and `backend-node/.env.example`
are public on purpose. They are used on developer machines and in the disposable stack that the QA and Main
workflows start on a GitHub-hosted runner (`docker compose up`, see `_reusable-full-suite.yml`); that stack
is thrown away after each run. They must never be used in a shared QA or production deployment. Nothing
below applies to them except "replace before any non-local, shared or deployed use".

General rules: generate the new value first, store it only in the host's secret store (never in Git,
chat or logs), deploy it, confirm the app works, then revoke the old value. If the old value was
exposed, treat the time until revocation as an incident.

| Secret | Exists today? |
| --- | --- |
| `JWT_SECRET` | Yes (local only; QA/production values do not exist because nothing is hosted) |
| Database password | Yes (local Compose only; hosted databases do not exist yet) |
| Supabase service key (`SUPABASE_SERVICE_KEY`) | **No.** Supabase does not exist yet |
| Vercel tokens and environment variables | **No.** Vercel does not exist yet |

## JWT_SECRET

**Rotating it logs everyone out:** every token signed with the old secret fails verification, so all
players and admins must sign in again. Do it at a quiet time and tell users.

1. Generate: `openssl rand -hex 32` (the server requires at least 32 bytes outside development).
2. Set the new value in the environment of the backend (`JWT_SECRET`).
3. Restart the backend (the value is read at start).
4. Check that an old token gets `401` and a fresh login works.
5. Remove the old value everywhere it was stored.

## Database password

1. Generate a long random password.
2. In an interactive `psql` admin session run `\password <app role>` and type the new password at the
   prompt. It is hashed on your machine and never appears in the command line, shell history or server
   statement log. Do not paste the password into `ALTER ROLE ... PASSWORD '...'`, and check
   `log_statement` is not `all` while you do this.
3. Update `DATABASE_URL` in the backend (and the analytics service when it exists) and restart them.
4. Check the health of the API and that a booking can be read.
5. Local Compose: the password lives in the `pgdata` volume. Prefer `\password` as above, then update
   `DATABASE_URL`. Only if you recreate the volume (`docker compose down -v`, which erases local data), first
   change **both** the PostgreSQL initialisation password (`POSTGRES_PASSWORD`) and the password in the
   backend (and analytics) connection string in `docker-compose.yml`; changing only one leaves the services
   unable to authenticate.

## Supabase service key (not yet existing)

When Supabase exists: create a new key in the dashboard, deploy it to the backend only (the service key
bypasses row-level security and must never reach the frontend), confirm uploads work, then revoke the
old key. Rotate the database password in the same sitting if the key was exposed.

## Vercel tokens (not yet existing)

When Vercel exists: create the new token (or edit the environment variable) in the Vercel dashboard,
update where it is used (for example a GitHub Actions secret), redeploy, then delete the old token.
Review the deployment log for the time the old token was exposed.

## After any rotation

Record the date and reason (not the value) in the incident or ticket notes, and run the Main workflow's
secrets scan to confirm nothing new was committed.
