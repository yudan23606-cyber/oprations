# M3 Task 2 Report

## Outcome

Implemented versioned storyboards and shots, multi-character bindings with live authorization, and deterministic shot-route validation.

Created:

- `server/shotRouter.js`
- `server/storyboards.js`
- `test/storyboards.test.js`

No plan, brief, or synced source file was modified. No dependency was added and nothing was pushed.

## Delivered behavior

- Supports exactly eight visual routes: `ai_video`, `project_asset`, `screen_recording`, `image`, `ui_demo`, `text_animation`, `chart`, and `avatar`.
- Rejects invalid route, camera, duration, transition, product-UI, exact-text, and chart-source combinations.
- Creates storyboards only against the live current script and Task 1 video-project/account/platform/workflow validation.
- Creates stable Shot records with immutable increasing ShotVersion history.
- Supports generated-shot replacement, manual shots, new versions, rollback-as-new-version, exact active-shot reorder with revision conflicts, and non-destructive deactivation.
- Invalidates current asset confirmations to `needs_reconfirmation` while preserving candidate and confirmation rows.
- Reuses M2 `resolveCharacterAccess` for owned primary, same-project granted peers, cross-project grants, account restrictions, grant windows/revocation, and every multi-role binding.
- Revalidates project, account, platform, workflow, current script, primary character, and all live shot roles before mutations.
- Marks only shots related to a newly invalid supporting character as `AUTHORIZATION_REQUIRED` and preserves unrelated shots and all history.
- Returns deep-cloned consumer-safe DTOs and excludes credential-shaped fields, paths, bytes/binary containers, owner-only knowledge/assets, and raw error details.
- Keeps generated content dynamic; no banking, interview, or resume defaults were added.

## TDD evidence

The implementation followed RED-GREEN cycles:

1. Shot Router tests failed with `MODULE_NOT_FOUND` before `server/shotRouter.js` existed, then all five router tests passed.
2. Storyboard/Shot tests failed with `MODULE_NOT_FOUND` before `server/storyboards.js` existed, then the state-machine and authorization tests passed.
3. Superseded-script and rollback-source authorization tests each failed with a missing expected exception, then passed after live revalidation was added.
4. Binary/raw-error sanitization failed by exposing the controlled fixture, then passed after the safe clone rejected binary containers and raw error fields.
5. Generated-shot replacement sequence reuse failed with `[2, 3]` instead of `[1, 2]`, then passed after gap-aware allocation was added without moving manual shots.

## Self-review

- Checked every brief requirement against an observable test.
- Confirmed version inputs are sanitized before storage and output objects cannot mutate persisted records.
- Confirmed failed validation does not append storyboard, shot, version, candidate, or confirmation rows.
- Confirmed rollback revalidates roles from the source version, not only the current version.
- Confirmed reorder changes Shot sequence values and the Storyboard revision without changing Shot identity, pointer, status, or history.
- Confirmed replacement preserves manual shots and historical generated shots while reusing free sequence slots.
- Mutation check covers wrong route/enum, missing primary, duplicate/unknown character, bad grant branch, stale version/revision/script pointers, missing active Shot ID, deleted current script, missing confirmation invalidation, and unsafe DTO payloads.

## Verification

The final verification commands are recorded after the last implementation change:

- `node --test test/storyboards.test.js`
- Task 1/M2 focused tests
- `npm.cmd test`
- `npm.cmd run check`
- `git diff --check`

The full suite emits the repository's existing `MODULE_TYPELESS_PACKAGE_JSON` warnings for frontend ES modules; there are no failures caused by this task.

Commit message: `feat: add versioned storyboards and shot routing`
