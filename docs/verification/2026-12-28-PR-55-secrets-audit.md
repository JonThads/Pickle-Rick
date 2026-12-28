# PR-55 secrets audit record (NFR-03)

Dated 2026-12-28. The repository is public. This record keeps three kinds of evidence apart.

## 1. Supplied historical evidence (not re-run here)

- A manual Main run on 2026-12-28 scanned the full history, 79 commits, and found exactly one item:
  `405962835b139b7755dcf4e60a9d0421d2404306:backend-node/test/bcrypt-compatibility.test.js:generic-api-key:11`.
- It is a false positive: a made-up test password (`PASSWORD` in that test) used nowhere else. It is the
  only entry in `.gitleaksignore`, with no broader exclusion.
- 79 is a dated count, not an expected number.

## 2. Supplied failure evidence: why release scans covered zero commits

Main runs 51 and 52 logged "0 commits scanned". `gitleaks/gitleaks-action@v2` adds
`--log-opts=--no-merges --first-parent` on pull requests and pushes, which skips merged history, so
release pull requests and pushes (all merge commits) scanned nothing. Only the manual run scanned the
full history. This was supplied from the run logs; it was not independently re-checked here.

## 3. Checks made in this change (static, 2026-12-28)

Files read: `db/schema.sql` (no `INSERT` statements, so there is no seed data), `backend-node/.env.example`,
`testing/playwright/credentials.example.json`, `testing/postman/environments/local.postman_environment.example.json`,
`testing/postman/fixtures/avatar.svg`, `testing/postman/PickleRick.postman_collection.json`,
`testing/playwright/fixtures/base.ts`, `testing/k6/lib/auth.js`, and the test files that define passwords
(`backend-node/test/*.test.js`, Playwright specs).

- **Real user data:** none found. Emails use the reserved or invented domains `@picklerick.test`
  (`pw-jordan`, `pw-alex`, `pw-none`, `pw-adminxyz`); the avatar is a green circle titled "Disposable Postman profile fixture".
- **Real credentials:** none found. Passwords are throwaway test values (`changeme`, `test-password`,
  `Disposable-...-42`, `K6-test-pw-1!`, `PickleRick-compat-1`) or the local-only Compose values
  (`pickle_rick_pw`, `local_dev_secret_change_me`, Grafana `admin`), now labelled local-only in `docker-compose.yml`.
  A search for private-key headers, `AKIA`, `ghp_`, `sk_live` and JWT-shaped strings matched no file.
- **Environment files:** only `backend-node/.env.example` (placeholders) is in the tree; `.env` and `.env.local`
  are ignored, as are `testing/playwright/credentials.json` and the local Postman environment.
- **Uploaded photos:** `backend-node/uploads/` holds only `.gitkeep`; `.gitignore` excludes everything else there.
- Limit: these were read in a checkout without network or Git history access, so this covers the current
  tree only. Older history is covered by the supplied scan in section 1.

## 4. Pipeline behaviour still to be confirmed

**Not done in this change:** the `secrets-scan` job in `.github/workflows/main.yml` is **unchanged** and
still scans zero commits on release pull requests and pushes. The fix needs gitleaks 8.24.3 pinned with a
checksum verified before it runs, and no trusted checksum for that archive exists in the repository or was
supplied; there was no network to establish one, and a checksum was not invented. Once the CEO or Hermes
supplies the SHA-256 of the 8.24.3 Linux x64 release archive from a trusted source, the job should download
that archive, run `sha256sum -c`, then `gitleaks git --redact --exit-code 1` over the full history (checkout with `fetch-depth: 0`
and `fetch-tags`), without `--first-parent` or `--no-merges`, with `contents: read` only.

After that fix, the first real run is the `qa` to `main` pull request. Still to record there: the scan
executes, covers the intended history, accepts only the one fingerprint, and the later Main push and manual runs.

## 5. Still open

- GitHub secret scanning and push protection: repository settings, CEO only. **Open, not done.**
- The workflow fix and its checksum (section 4). **Open.**
- Live validation on the `qa` to `main` pull request. **Open.**
- Vercel and Supabase do not exist yet; their rotation steps are in [rotate-secrets](../workflow/rotate-secrets.md).
