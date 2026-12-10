# History Order and Avatars Implementation Plan

> **For agentic workers:** Use executing-plans inline. Steps use checkbox syntax.

**Goal:** Correct historical conversation dates and retrieve missing WhatsApp avatars.
**Architecture:** Use real message timestamps for API ordering, keep unknown conversation timestamps at zero, and share resilient avatar lookup through the OpenWA adapter. Reset browser image failures when the source changes.
**Tech Stack:** Node 24, TypeScript, SQLite, Fastify, React, Capacitor.
**Spec:** `docs/superpowers/specs/2026-12-10-history-order-avatars-design.md`

## Global Constraints

- Implement inline; no agents, new runtime dependencies, OpenWA deployment changes or customer sends.
- Preserve account isolation and messages received while history is synchronizing.
- Commit server/dist and web/dist; keep final APK assets consistent with web/dist.

## Review Focus

- Existing conversations with fabricated last_message_at must sort by actual message dates immediately.
- An incoming live message during sync must remain the most recent message.
- Missing batch entries must be retried without losing successful pictures.
- Null pictures and temporary failures must terminate without indefinite retry.
- A privacy LID and a changed avatar URL must use the correct identity and show the new image.

### Task 1: Real historical dates

**Files:** `server/src/service.ts`, `scripts/history-avatar-regression.test.mjs`.
**Interface:** Existing ensureConversation, discoverAccountChats, conversationDto and listConversations.

- [x] Add local HTTP gateway tests for discovered historical chats and preexisting incorrect timestamps; run and confirm failures.
- [x] Initialize unknown dates to zero; return/order conversation DTOs by actual last message time, including already imported data.
- [x] Verify new live messages remain newest during history sync and duplicate timestamp corrections update the API date.

### Task 2: Reliable avatar API

**Files:** `server/src/providers/openwa.ts`, `server/src/service.ts`, same regression file.
**Interface:** getProfilePictures(account, sessionId, ids), new getProfilePicture(account, sessionId, id).

- [x] Add failing tests for partial batches, single-avatar fallback, LID identity, URL refresh and sync persistence.
- [x] Retry omitted batch ids in bounded small groups; use the documented single-avatar endpoint for missing/current contact photos.
- [x] Apply results across history and directory entry points, preserving valid avatars on temporary failures.
- [x] Run all isolated server regression files.

### Task 3: Browser and release

**Files:** `web/src/components/ui.tsx`, `scripts/ui-regression.test.mjs`, release versions, docs and generated artifacts.

- [x] Reproduce a failed old avatar followed by a valid replacement in the browser; fix image failure state and verify.
- [x] Run browser regressions and production builds; review the diff and document the API caveats.
- [x] Sync/build Android, verify version and certificate, compare embedded web assets, and replace root APK.
- [x] Review the final diff and prepare the main release commit; publication follows the existing workflow.

## Verification record

- Server and web production builds passed for 0.9.36.
- 42 server regressions passed: 18 existing audit tests and 24 history/avatar cases.
- All 28 browser regressions passed; the new-URL avatar case also passed after the fixture version was updated.
- Review reproduced and fixed three additional identity cases: unresolved LIDs being converted into phone IDs, LID avatar lookups reusing phone avatars, and the reverse cache collision.
- Additional failures proved that a later failed picture batch must retain earlier results, and stale contact metadata must not overwrite an existing photo when fresh lookup fails. Both now pass.
- Standalone HTTP smoke passed with a new local database: authorization, real history dates, descending order with pinned priority, loaded images, desktop and 390px layouts, mobile chat, and no browser exceptions.
- Android offline assembleDebug passed; package is 0.9.36 / code 85. apksigner verification exited 0, with v1/v2 signatures and the same certificate as code 84.
- All 12 web/dist files match their embedded APK counterparts by SHA-256. Root APK matches the Gradle output.
- APK SHA-256: BA9C71D419F67DC33F0F9DA967300EE69EF887C07DFDAE9AAED8E0DE53E26625.
- No connected Android device: installation, native media opening, notifications and background behavior were not exercised on hardware.
