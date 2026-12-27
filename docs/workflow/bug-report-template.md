# Bug report template

Use this to report a defect so that someone else can reproduce it, fix it and retest it
([PR-125](https://pickle-rick.atlassian.net/browse/PR-125)). It changes no Jira workflow or fields.

## How to use it

1. Copy everything inside the box under [Template](#template) into a new Jira issue description.
2. Fill in every **Required** section. Write `Unknown` or `Not applicable`, with a reason, instead of
   leaving one empty.
3. Add **Optional** sections when you have the information.
4. When the fix is ready, the tester completes the **Required at retest** section in the same issue.

Before attaching anything, remove passwords, tokens, cookies, connection strings and other people's
personal data.

## Severity and priority

Severity is how bad the defect is. The reporter sets it and says why. Priority is how soon it should be
fixed. It is decided at triage, so a reporter may leave it blank.

| Severity | Meaning |
|---|---|
| Critical | Security breach, data loss, or the application cannot be used; no workaround |
| High | A main feature fails or gives wrong results; no reasonable workaround |
| Medium | A feature is impaired but there is a workaround, or the failure needs unusual conditions |
| Low | Cosmetic or minor; the task can still be completed |

## Template

```markdown
Title: [Module] Observed problem

## Summary and user impact (Required)
What goes wrong, who is affected, and what they cannot do.

## Environment (Required)
- Environment: local / QA / demo
- URL (without tokens or query secrets):
- Branch and commit:
- Browser and version:
- Operating system:
- User role: player / admin

## Preconditions and test data (Required)
Accounts by role, courts, dates, time slots and settings needed. No passwords or tokens.

## Steps to reproduce (Required)
1.
2.
3.

## Expected result (Required)
What should happen, and the rule or requirement that says so if you know it.

## Actual result (Required)
What happens instead. Observed facts only.

## Reproduction frequency (Required)
For example, 3 of 3 attempts.

## Severity (Required)
Critical / High / Medium / Low, because ...

## Priority (Optional, set at triage)

## Suspected cause (Optional)
A theory, clearly separate from what was observed.

## Evidence (Required; "pending" with a reason is acceptable)
Screenshots, recordings, logs or request and response details, with sensitive data removed.

## Traceability (Required; say "none found" if so)
- Requirement or rule (BR / FR / NFR / UC):
- Test case Ref No (for example AUTH-01-001):
- Related issues:
- Fix pull request or commit:

## Test data cleanup (Required)
What was created, and whether it has been removed.

## Retest record (Required at retest)
- Commit:
- Environment:
- Date:
- Result: Pass / Fail / Blocked (give the reason if Blocked)
- Evidence:
- Regression coverage (test added or run):
- Test data cleanup:
```

## Completed example (not a new defect)

> **Example only - not a new defect.** Based on the fixed defect
> [PR-116](https://pickle-rick.atlassian.net/browse/PR-116). Commit `52a3059` confirms the problem and
> its fix. Every value marked *(illustrative)* was made up to show how to fill in the template, and is
> not evidence of what was originally observed.

**Title:** EXAMPLE, not a new defect: [Player dashboard] Calendar popover is clipped by the court card

**Summary and user impact:** The date picker is cut off by the edge of the court card, so a player
cannot see or select some dates *(illustrative impact)*.

**Environment:** local *(illustrative)*; `http://localhost:5173` *(illustrative)*; branch and commit:
unknown, as the original was not recorded; browser and operating system: Chrome 130 on Windows 11
*(illustrative)*; user role: player.

**Preconditions and test data:** One player account and one court in the player's location
*(illustrative)*.

**Steps to reproduce** *(illustrative)*:

1. Sign in as a player.
2. On the dashboard, find a court card and select the court to show its booking controls.
3. Open the date picker on that card.

**Expected result:** The whole calendar is visible and every eligible date can be selected. Past dates stay disabled.

**Actual result:** The calendar popover is clipped by the court card.

**Reproduction frequency:** 3 of 3 attempts *(illustrative)*.

**Severity:** Medium, because booking is impaired for some dates *(illustrative assessment)*.

**Priority:** not recorded.

**Suspected cause:** The slot-picker card hid overflowing content. The fix set `overflow: visible`.

**Evidence:** Not available for the original defect.

**Traceability:** requirement: none found; test case Ref No: none found; related issues: PR-117,
PR-118, PR-119 (fixed in the same commit); fix commit: `52a3059`.

**Test data cleanup:** Not applicable for this example.

**Retest record:**

- Commit: `52a3059`
- Environment: local *(illustrative)*
- Date: 2026-11-02 *(illustrative)*
- Result: Pass *(illustrative)*
- Evidence: screenshot `calendar-after-fix.png` showing the whole calendar *(illustrative)*
- Regression coverage: manual check of the date picker on two court cards *(illustrative)*
- Test data cleanup: not applicable, no data created *(illustrative)*
