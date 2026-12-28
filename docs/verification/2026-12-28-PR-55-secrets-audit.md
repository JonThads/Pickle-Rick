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

**Configured in this change (not yet run on GitHub; nothing below is verified behaviour):** the `secrets-scan` job in
`.github/workflows/main.yml` no longer uses `gitleaks/gitleaks-action@v2`. It is set to download the gitleaks 8.24.3
Linux x64 archive, run `sha256sum -c` before extracting it, then run `gitleaks git --redact --exit-code 1
--log-opts="--all --diff-merges=first-parent"` over a `fetch-depth: 0` checkout (every fetched branch and tag; no
`--first-parent` walk or `--no-merges`). `--diff-merges=first-parent` is there because Git prints no patch for
merge commits by default (Argus and QA review finding F-03), so a secret added only in a conflict resolution would
otherwise never be scanned. Before the real scan, a canary step builds a throwaway repository whose only secret
(a random value made at run time) appears in a merge-conflict resolution, and fails the job unless the verified
gitleaks reports it (exit code 2). A checksum mismatch, a scanner error, a finding not in `.gitleaksignore`
and a "0 commits scanned" report all fail the job. The job is limited to `contents: read` (narrower than the
workflow default) and uses no secret. Triggers are unchanged: `pull_request`, `push` and `workflow_dispatch`.

**Blocking dependency, not closed:** no trusted SHA-256 for the 8.24.3 archive exists in the repository or
was supplied, and there was no network to establish one; a checksum was not invented. `GITLEAKS_SHA256` in
the job is therefore the placeholder `UNSET-REPLACE-WITH-TRUSTED-SHA256`, and **the job fails closed until
the CEO (or Hermes with network access, confirmed by the CEO) replaces it** with the SHA-256 of
`gitleaks_8.24.3_linux_x64.tar.gz` from the release's checksums file. Until then the Main check is red on
purpose, so the `qa` to `main` pull request cannot pass.

How the step was exercised (2026-12-28, sandbox, fake scanner and fake download, so this proves the shell
logic only, not gitleaks itself; the review-fix round re-checked with real Git that the default `git log -p`
shows nothing for a conflict-resolution merge while `--diff-merges=first-parent` shows the added line, and that
the canary step passes, passes again on repeat, and fails when the merge option is removed, using a fake
scanner): placeholder checksum fails; wrong checksum fails; correct checksum runs
the scanner with the expected arguments, and again on a repeat run; scanner exit 1 (finding) and 126
(error) fail; "0 commits scanned" output fails.

After that fix, the first real run is the `qa` to `main` pull request. Still to record there: the scan
executes, covers the intended history, accepts only the one fingerprint, and the later Main push and manual runs.

## 5. Still open

- GitHub secret scanning and push protection: repository settings, CEO only. **Open, not done.**
- The trusted SHA-256 for the gitleaks archive, to replace the placeholder in the workflow (section 4). **Open; the job fails until it is set.**
- Live validation on the `qa` to `main` pull request. **Open.**
- Vercel and Supabase do not exist yet; their rotation steps are in [rotate-secrets](../workflow/rotate-secrets.md).
