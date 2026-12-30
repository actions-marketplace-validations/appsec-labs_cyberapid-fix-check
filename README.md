# CybeRapid Fix Check — GitHub Action

Ask the CybeRapid by AppSec Labs portal for one of two things from a GitHub workflow:

- **a fix check** of one of your projects — for example right after you deploy the fixes;
- **a release check** of the system your cover tests — right after you deploy a new release.

## Fix check

A fix check re-tests every finding of the project that is released to you in the portal and not yet marked fixed, as
if you had asked for it in the portal. **Each fix check uses one of the retest rounds included in your agreement.**
Run this step only when you want a fix check — for example in a release workflow, not on every push: each fix check
it asks for uses a retest round.

## Release check

A release check is an extra test of the system your cover tests, asked for by your pipeline after a deploy. It covers
what changed since the last full pentest, and is a full test when there is nothing to compare with or too much changed.
A test starts after a short wait, so releases that follow each other quickly are joined into one release check of the
newest version. Your cover includes a number of release checks a month; one counts as soon as its test is set to start.
Release checks must be set up for the cover — the portal lists the covers that take them under
**Settings → Integrations**.

The portal can also answer `accepted` and start no extra test:

- when a scheduled round of the cover is due within days and tests this release — nothing is counted;
- when the release checks of the month are used up — the reason shows on the cover's page in the portal;
- when the test cannot start, for example because the authorization to test the system is not complete or the system
  has no usable test account.

## Before you start

1. Your organization's main contact signs in to the portal and opens **Settings → Integrations**.
2. **Create API key**, give it a name (for example "GitHub"), and copy the key. It is shown once. For release checks,
   tick **This key may start tests** before you create it: it cannot be changed later.
3. In your GitHub repository, add the key as a secret: **Settings → Secrets and variables → Actions → New repository
   secret**, named `CYBERAPID_API_KEY`.
4. For a fix check, find the project ID: open the project's page in the portal; the ID is the `ProjectId=` value in the
   address (a GUID such as `3f2c9a52-7b1e-4d6a-9c0e-5a8d1b2f4e77`).
5. For a release check, copy the cover ID from **Settings → Integrations** in the portal. After a renewal the cover has
   a new ID: update it in this step.

## Usage

A fix check:

```yaml
- name: Ask for a fix check
  uses: appsec-labs/cyberapid-fix-check@v1
  with:
    api-key: ${{ secrets.CYBERAPID_API_KEY }}
    project-id: 3f2c9a52-7b1e-4d6a-9c0e-5a8d1b2f4e77
```

A release check, placed after the deploy step. With `continue-on-error`, your workflow goes on whatever the portal
answers:

```yaml
- name: Ask for a release check
  continue-on-error: true
  uses: appsec-labs/cyberapid-fix-check@v1
  with:
    api-key: ${{ secrets.CYBERAPID_API_KEY }}
    request: release-test
    cover-id: 7a1d4c80-2b5f-4e93-8d6a-1c9e0f3b5a27
```

The step sends the name of the tag or branch the workflow runs on as the version, and the commit of the workflow run.

| Input | Required | Holds |
|---|---|---|
| `api-key` | yes | The portal API key. Always pass it from a secret. |
| `request` | no | `fix-check` (the default) or `release-test`. |
| `project-id` | for a fix check | The project ID (the `ProjectId=` value in the address of the project's page). |
| `cover-id` | for a release check | The cover ID, shown in the portal under **Settings → Integrations**. |
| `version` | no | For a release check: the version you released, one line of at most 60 characters. Default: the name of the tag or branch, cut to 60 characters. |
| `base-url` | no | The portal address, https with no path. Default `https://portal.cyberapid.com`. |

| Output | Holds |
|---|---|
| `request-id` | The ID of the request (empty when a fix check was already waiting). |
| `state` | Fix check: `waiting` when it was asked; `already_waiting` when one was already waiting. Release check: `accepted` when it was asked. |
| `link` | The portal page where the request is followed: the fix checks of the project, or the page of the cover. |

The step prints the state of the request and the portal link. The result is in the portal; it is never sent to GitHub.

## What the step answers

### For a fix check

| Case | The step |
|---|---|
| The fix check was asked | Passes; state `waiting` — the request is waiting to be recorded in the portal. |
| A fix check of the project is already waiting | Passes with a warning; no new fix check is asked. |
| A fix check cannot be asked now (for example, the included retest rounds are used up) | Fails with the portal's reason; nothing is asked. |
| No finding of the project is open for a fix check | Fails with the portal's reason; nothing is asked. |
| The fix check must be asked in the portal | Fails with the portal's reason; nothing is asked — ask for it from the project's fix check page in the portal. |
| The key is missing, wrong or revoked | Fails: create a new key and update the secret. |
| The project is not one of your organization's projects | Fails; nothing is asked. |
| Too many calls with the key (more than 60 a minute) | Fails; nothing is asked — run it again a minute later. |
| The portal did not answer within 30 seconds | Fails; the fix check may or may not have been asked — check the fix checks of the project in the portal before running it again (a second request is refused while the first one is waiting). |
| The portal answered in an unexpected way | Fails; the fix check may have been asked — check the portal before running it again. |

After the request is asked, its state can be read with the portal API:
`GET /api/v1/projects/{project-id}/fix-checks/{request-id}` answers `waiting`, `recorded` (the fix check is planned or
under way), `finished` (the request is closed: its result is shown in the portal, or — when a later fix check request of
the project took it over — the result of that later request) or `not_recorded` (the request was not taken). The portal
API reference is on the portal's Documentation page.

### For a release check

| Case | The step |
|---|---|
| The release check was asked | Passes; state `accepted` — the request is waiting to be recorded in the portal. An extra test may not start: see [Release check](#release-check). |
| The key may not start tests | Fails with the portal's reason; nothing is asked — create a key with **This key may start tests** ticked. |
| Release checks are not set up for the system, or the cover is not active | Fails with the portal's reason; nothing is asked. |
| The version breaks its rule (one line of at most 60 characters) | Fails with the portal's reason; nothing is asked. |
| The key is missing, wrong or revoked | Fails: create a new key and update the secret. |
| The cover is not one of your organization's covers | Fails; nothing is asked. |
| Too many calls (more than 60 a minute with the key, or 20 an hour for the cover) | Fails; nothing is asked — the message says how long to wait. |
| The portal did not answer within 30 seconds | Fails; the release check may or may not have been asked. Running the step again is safe: calls for one cover that come close together are joined into one release check. |
| The portal answered in an unexpected way | Fails; the release check may have been asked — check the portal before running it again. |

`accepted` says that the portal took the request, not that a test runs. What becomes of it can be read with
`GET /api/v1/covers/{cover-id}/release-tests/{request-id}`; the portal's Documentation page lists every state.

## Your key stays private

The key is sent only to the portal address, in the `Authorization` header (`Bearer <key>`) — never in a link. The
step masks it in the job log and never prints it, also not in an error. Revoking the key under
**Settings → Integrations** stops it.

## Development

No dependencies; Node.js 24.

```
node --test
```

The tests replace every HTTP call; they never reach a portal.
