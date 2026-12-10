# Sync and Settings Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans in this session. Steps use checkbox syntax; the user requires direct implementation without delegation.

**Goal:** Resolve sync throttling and unsupported channel feedback, add confirmed conversation deletion, selectable ASR models and editable account remarks.
**Architecture:** Share gateway read scheduling and classify upstream errors. Preserve the existing API with an explicit localOnly deletion option and durable history exclusions. Reuse current Sheet/model-chip UI patterns and guard asynchronous updates by request identity.
**Tech Stack:** TypeScript, Fastify, SQLite, React, Puppeteer, Capacitor/Android.
**Spec:** `docs/superpowers/specs/2026-12-10-sync-settings-design.md`.

## Global Constraints

- Direct execution, no subagents; no new runtime dependencies or gateway/deployment changes.
- Preserve account isolation and existing send/refresh and logout behavior; test only local disposable data.
- Release 0.9.37 / code 86 with tracked server/dist, web/dist and APK.

## Review Focus

- A gateway cooldown applies across sessions; a different gateway must remain usable.
- Touch scrolling and short clicks must not delete or open the confirmation accidentally.
- A deleted conversation must stay absent when delayed sync/list/message responses arrive.
- A delayed model list must not replace the currently selected ASR interface's models.
- Renaming an account must preserve the existing session, history and credentials.

---

### Task 1: Gateway reads and history
Files: `server/src/providers/openwa.ts`, `server/src/service.ts`, `server/src/routes.ts`, new `scripts/sync-settings-regression.test.mjs`.
Interfaces: `apiGet` retains its existing callers; upstream errors expose `code`, `status` and optional `retryAfterSeconds`.
- [x] Write and run failing tests for full Retry-After waits, shared cooldown/pacing, structured 429/501, first-page reuse and unresolved LID candidates.
- [x] Implement gateway scheduling, retry classification and history first-page reuse.
- [x] Build server and verify targeted regressions pass.

### Task 2: Local deletion
Files: `server/src/db.ts`, `server/src/service.ts`, `server/src/routes.ts`, `web/src/App.tsx`, `web/src/components/ConversationList.tsx`, `web/src/styles.css`; server/UI regression files.
Interfaces: `DELETE /api/conversations/:id?localOnly=true`; ConversationList uses `onDeleteConversation(conv): Promise<void>` and `registerBack`.
- [x] Reproduce deletion calling the gateway, leftover jobs, delayed sync resurrection and missing desktop/mobile delete actions.
- [x] Persist account/JID deletion exclusions, cancel deleted jobs and guard history continuations; process conversation.deleted in App.
- [x] Add 3000ms pointer gesture and accessible desktop confirmation; cancel on movement/scroll/release/unmount.
- [x] Verify cancellation, account isolation, message/list races and delete failures.

### Task 3: Settings and channel feedback
Files: `web/src/components/Settings.tsx`, `web/src/components/Features.tsx`, `server/src/routes.ts`, server/UI regression files.
Interfaces: existing model-list, settings and account PATCH APIs; channel capability failure uses `GATEWAY_UNSUPPORTED`.
- [x] Write/run regressions for ASR click selection, stale model requests, editable remarks, empty names and channel unsupported state.
- [x] Implement model selection/search with request guards; add local remark editor and account.updated name propagation.
- [x] Show a persistent channel-list limitation with retry; retain independently supported subscribe/create operations.
- [x] Build web and verify desktop and 390px mobile behavior, including overflow and browser errors.

### Task 4: Verification and release
Files: version files, generated dist/APK, README, TROUBLESHOOTING and this plan.
- [x] Run all isolated service and browser regression files and review final source diff.
- [x] Verify real local HTTP service at desktop/mobile sizes with disposable data.
- [x] Build 0.9.37 / code 86; cap sync, offline Android build, check certificate and embedded web SHA-256.
- [x] Document results and limits; run diff checks and prepare the release artifacts for commit/push.

Delivery step: commit/push main, then verify the remote SHA and clean workspace before reporting completion to the user.

## Verification and review

- Server build passed. All 42 existing service regressions and 18 sync/settings regressions passed, including new-process deletion persistence, stale webhook exclusion, shared status polling and live-message restoration without automatic history import.
- Web build passed; all 42 browser regressions passed. Tests cover three-second mobile hold/release, movement cancellation, keyboard and context-menu actions, failed deletes, delayed list/message responses, remote deletions, selectable ASR models, stale model requests, local/remote account remarks and account-scoped channel capability recovery.
- Disposable local HTTP smoke passed at 1280×860 and 390×780 with authentication, persisted ASR and remarks, deletion, chronological order and pins, structured 501 and no browser exceptions or horizontal overflow. Screenshots were visually reviewed; mobile cancel remains above navigation after sheet animation.
- Android cap sync and offline assembleDebug passed. aapt confirms com.wacrm.app / 0.9.37 / code 86; apksigner exits 0 with v1/v2 signatures and the unchanged certificate. All 12 packaged web files match web/dist; root APK matches the build, SHA-256 AD0A7F77F73DE4799BC0809A61EC06FE0E5FB8FAECBF831FF2349E9DF6BCC260.
- Final source review performed directly as the user requires no delegation. No unresolved blocking findings. Reused existing API/Sheet/cache patterns and kept the existing upstream-delete option for Chat compatibility; list deletion explicitly uses localOnly.
- Existing media transfers remain outside the JSON-read queue. Channel support is bounded by the gateway engine. No production WhatsApp sends were used; adb reports no devices, so physical upgrade/native background and notification behavior are unverified.
