# CybeRapid Fix Check — GitHub Action

Ask for a fix check of one of your projects in the CybeRapid by AppSec Labs portal from a GitHub workflow — for
example right after you deploy the fixes.

A fix check re-tests every finding of the project that is released to you in the portal and not yet marked fixed, as
if you had asked for it in the portal. **Each fix check uses one of the retest rounds included in your agreement.**
Run this step only when you want a fix check — for example in a release workflow, not on every push: each fix check
it asks for uses a retest round.

## Before you start

1. Your organization's main contact signs in to the portal and opens **Settings → Integrations**.
2. **Create API key**, give it a name (for example "GitHub"), and copy the key. It is shown once.
3. In your GitHub repository, add the key as a secret: **Settings → Secrets and variables → Actions → New repository
   secret**, named `CYBERAPID_API_KEY`.
4. Find the project ID: open the project's page in the portal; the ID is the `ProjectId=` value in the address (a GUID
   such as `3f2c9a52-7b1e-4d6a-9c0e-5a8d1b2f4e77`).

## Usage

```yaml
- name: Ask for a fix check
  uses: appsec-labs/cyberapid-fix-check@v1
  with:
    api-key: ${{ secrets.CYBERAPID_API_KEY }}
    project-id: 3f2c9a52-7b1e-4d6a-9c0e-5a8d1b2f4e77
```

| Input | Required | Holds |
|---|---|---|
| `api-key` | yes | The portal API key. Always pass it from a secret. |
| `project-id` | yes | The project ID (the `ProjectId=` value in the address of the project's page). |
| `base-url` | no | The portal address, https with no path. Default `https://portal.cyberapid.com`. |

| Output | Holds |
|---|---|
| `request-id` | The ID of the fix check request. |
| `state` | `waiting` when the fix check was asked; `already_waiting` when one was already waiting. |
| `link` | The portal page where the fix checks of the project are followed. |

The step prints the state of the request and the portal link. The fix check result is in the portal, on that page;
it is never sent to GitHub.

## What the step answers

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
`GET /api/v1/projects/{project-id}/fix-checks/{request-id}` answers `waiting`, `recorded` (the fix check is planned
or under way), `finished` (the request is closed: its result is shown in the
portal, or — when a later fix check request of the project took it over — the result of that later request) or `not_recorded` (the request was not taken). The portal API
reference is on the portal's Documentation page.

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
