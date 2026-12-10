# Status Read Regression — 0.9.38

User report: status stories no longer load after 0.9.37. Work is performed directly in this session without delegation.

## Reproduction and cause

- A disposable local OpenWA HTTP fixture returned real nonempty status payloads to the built Fastify service with an isolated SQLite database.
- Holding the optional profile-picture endpoint prevented `/api/status` from completing even though the story list had already arrived.
- Thirty senders without cached photos produced 121 gateway GETs: one status list plus four metadata reads per sender. At the shared default interval of 750ms, the 120 intervals alone add approximately 90 seconds; retries/network latency can add more.
- Existing UI tests returned only empty status lists, so they missed this interaction between status enrichment and the newly shared read queue. No production status response or logs were inspected; this establishes a reproducible regression in the application, not the current state of the live gateway.

## Changes and checks

- [x] Run failing regressions for blocked optional metadata, gateway request amplification, per-account saved metadata and LID/phone separation.
- [x] Return status content after the list read. Resolve names and photos from the selected account's local directory without sender-by-sender gateway reads.
- [x] Preserve the JID namespace and use recorded LID mappings only. Reuse the existing avatar-lookup exclusion for unresolved privacy conversations.
- [x] Show persistent status-read errors with manual retry. Retain already loaded stories after a failed refresh; show the empty state only after a successful empty read.
- [x] Reproduce the multi-account mobile header overflow and the story viewer appearing below navigation using actual hit-testing. Constrain the account selector and render the viewer into the document body.
- [x] Run final server/browser regression suites and inspect desktop/mobile HTTP screenshots.
- [x] Build 0.9.38 / Android code 87; verify the unchanged signing certificate and all packaged web file hashes.
- [x] Record final validation and limitations and review the source diff for release.

Constraints: no gateway/deployment changes, added server dependencies or real customer sends. Keep native Android back handling, media paths, account isolation and shared read pacing.

## Final verification

- Server and web production builds passed. All 67 service regressions and 45 browser regressions passed. This includes nonempty stories, blocked optional metadata, request amplification, both LID/phone isolation directions, known mappings and sender payload variants.
- The final independent HTTP smoke at the default 750ms interval returned 30 senders in 29ms with exactly one list request. Authentication, saved names, desktop/mobile viewer, account switching, cached content after 429 and manual retry passed with no browser exceptions.
- Screenshots at `C:/Users/x9981/AppData/Local/Temp/opencode/wa-status-0938-vHBw7j` were visually reviewed after the header/portal fixes; the final run at `wa-status-0938-o87nWO` repeated the same checks after the final sender compatibility change. Browser regressions also hit-test header controls at 390px/320px and verify the viewer covers navigation.
- Native assets were synchronized, and offline Gradle assembleDebug passed. aapt confirms `com.wacrm.app`, version 0.9.38 / code 87; apksigner exits 0 with v1/v2 signatures and the unchanged certificate. Existing META-INF warnings remain. All 12 packaged web files match web/dist; the root APK matches the build with SHA-256 `FF257854F389C0E12A89D22D1D42C4FA394829F28F1EDEFD3DB3CE7896DFF8F1`.
- Source review was performed directly as requested. No unresolved blocking findings. No production status/log inspection or real customer sends were used; physical Android upgrade/native notification/background behavior remains unverified because adb reports no connected devices.

Delivery step: commit/push main, then verify the remote SHA and clean workspace before reporting completion.
