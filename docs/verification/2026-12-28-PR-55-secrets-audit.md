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

**Configured in this change (not yet run on GitHub):** the `secrets-scan` job in
`.github/workflows/main.yml` no longer uses `gitleaks/gitleaks-action@v2`. It is set to download the gitleaks 8.24.3
Linux x64 archive, run `sha256sum -c` before extracting it, then run `gitleaks git --redact --exit-code 1
--log-opts="--all --diff-merges=remerge"` over a `fetch-depth: 0` checkout (every fetched branch and tag; no
`--first-parent` walk or `--no-merges`). `--diff-merges=remerge` is there because Git prints no patch for
merge commits by default (Argus and QA review finding F-03), so a secret added only in a conflict resolution would
otherwise never be scanned. Before the real scan, a canary step builds a throwaway repository whose only secret
(a random value made at run time) appears in a merge-conflict resolution, and fails the job unless the verified
gitleaks reports it (exit code 2). A checksum mismatch, a scanner error, a finding not in `.gitleaksignore`
and a "0 commits scanned" report all fail the job. The job is limited to `contents: read` (narrower than the
workflow default) and uses no secret. Triggers are unchanged: `pull_request`, `push` and `workflow_dispatch`.

**Added after the second review (2026-12-28):** the job keeps its name `Secrets scan diff`, because `main`'s
branch protection requires that check (checked 2026-12-28); renaming it would block merges. Three further
changes close review findings: (1) both scans pass `--ignore-gitleaks-allow`, so an inline `gitleaks:allow`
comment cannot hide a finding and `.gitleaksignore` stays the only exception; a second canary (a random fake key
with that comment) must still be reported or the job fails. (2) `--diff-merges=remerge` covers only two-parent
merges, so the job fails if `git rev-list --all --min-parents=3` lists any merge with three or more parents
(octopus merges), until complete coverage exists; a throwaway octopus merge proves the check works before the real
check runs. This repository has none today (checked in a scratch repository with the same command; the real history
could not be listed in the sandbox, because the worktree's Git directory was not reachable there). (3) Checkout sets
`persist-credentials: false`, so the read-only `GITHUB_TOKEN` it uses to fetch is not left in the Git config.
Checked here: the workflow parses as YAML, the extracted script passes `bash -n`, the job name and
`contents: read` permission are as stated, and the octopus check found a throwaway 3-parent merge on two repeated
runs. Not run: gitleaks itself (not installed in the sandbox, no network), so the two new gitleaks canaries and
the `--ignore-gitleaks-allow` flag are untested here and first run on GitHub.

`--diff-merges=remerge` shows only what differs from Git's automatic merge, so merge commits do not repeat
lines already scanned in their source commits. `first-parent` diffs would have reported the known test
password again under each merge commit (QA finding F-05).

The archive's SHA-256 is `9991e0b2903da4c8f6122b5c3186448b927a5da4deef1fe45271c3793f4ee29c`,
read on 2026-12-28 from `gitleaks_8.24.3_checksums.txt` in the same GitHub release. It detects a changed or
corrupted download; it is not an independent signature of the publisher.

**Local run of the job's script (2026-12-28, Hephaestus, real gitleaks 8.24.3, before review):** the download
passed `sha256sum -c`; the merge-only canary was detected; 145 commits were reachable from all fetched refs;
gitleaks reported 84 commits scanned (commits with no added lines are not counted) and **no leaks found**, with
the one fingerprint in `.gitleaksignore`. Exit status 0. This is not the GitHub runner.

Still to record after the `qa` to `main` pull request: the job runs on GitHub and passes, and the later Main
push and manual runs.

## 5. Still open

- GitHub secret scanning and push protection: repository settings, CEO only. **Open, not done.**
- Live validation on the `qa` to `main` pull request. **Open.**
- Vercel and Supabase do not exist yet; their rotation steps are in [rotate-secrets](../workflow/rotate-secrets.md).
