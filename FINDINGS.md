# FINDINGS

Technical notes from integrating **Bitmovin Observability** into the JW Player
OTT Web App (release v6.11.0, element-level `HTMLVideoElementAdapter`,
collector v2.56.0). Bitmovin's product is named Observability; the collector
package and its APIs retain the legacy `analytics` naming, which is preserved
below wherever code is referenced. Everything here was observed directly in
this rig — DevTools network captures,
collector payloads, and dashboard behavior — not taken from documentation.

## 1. Where element-level analytics goes blind

**Manifest failures are invisible to the video element.** On Chrome, JW Player
plays HLS via MSE: the `.m3u8` manifest is fetched by the player's own XHR
layer and decoded media is fed to the `<video>` element. A corrupted manifest
URL 404s inside JW's networking code — the element never receives a failing
`src`, never fires an `error` event, and the element-level collector reports
nothing. The chaos feature in this fork works around this by forcing failures
through the **progressive path** (a single broken `.mp4` source), where the
element sets `src` directly and a real `MediaError` fires.

**Error codes can be lost to teardown races.** Even when the element does
error, JW's own error handling (which renders the on-screen overlay, e.g. code
224003) can reset the media element before the collector reads
`video.error.code`. Observed result: the error sample ships with
`errorSeverity: "CRITICAL"` but **no `errorCode`**. Downstream consequence:
the session log shows `state: error`, but the session summary reports
"No Errors" and Top Errors counts zero — the dashboard's error aggregation
keys on the code, and an uncoded error is unclassifiable.

**Implication:** the element-level integration *detects* failed sessions but
cannot reliably *classify* them when a wrapping player owns the failure. Full
classification (player error taxonomy, failing network request, alertability)
requires the player-integrated collector — i.e., the Bitmovin Player's
built-in analytics. A partial workaround exists (capture JW's error code via
its JS API and attach it with `setCustomData()`), but it races the same
teardown and is not a substitute for player-level integration.

## 2. Player resilience masks injected failures

Breaking only the HLS/DASH manifest URLs did not produce a visible failure:
JW Delivery API playlists include progressive MP4 fallback sources, and the
player silently failed over to them. Effective failure injection required
reducing the source list to a single (broken) entry. Useful demo corollary:
the same mechanism can demonstrate graceful degradation instead of failure by
breaking only the manifest and letting failover succeed.

## 3. Completion metrics and browser throttling

Completion values attach to periodic playing heartbeats (~60s intervals) and
to the session-closing sample sent on page unload. Two traffic patterns
therefore under-report completion:

- **Backgrounded tabs.** Browsers clamp timers in hidden tabs; the heartbeat
  machinery slows or stalls, so watch time accrued while the tab is
  backgrounded may not be recorded. Foregrounded playback of a full title
  reports 100% correctly.
- **Sessions without a real unload.** SPA navigation between titles does not
  fire page-unload events, and headless bots that `browser.close()`
  mid-playback can kill the process before the final beacon escapes. These
  sessions end by timeout from the dashboard's perspective, without a final
  completion tally.

Demo consequence: keep the player window foregrounded while presenting, and
include bot sessions that watch a short title to its natural end so the
completion panel has data.

## 4. Dashboard timezone handling (reported bug)

The timezone setting lives on the license itself (Observability → Licenses →
select license → Time Zone) and appears to apply fixed standard-time offsets
with no daylight-saving logic: "Eastern Time" renders UTC-5 in July (correct
EDT is UTC-4), and selecting "Atlantic Time (Canada)" renders UTC-4 (correct
ADT is UTC-3) —
consistent with every entry being standard time year-round. Workaround in DST
season: select the zone one step east of your own. Side effect worth knowing:
time-range filters evaluate in display time, so a wrong zone can hide recent
sessions from "today"/"last hour" views.

## 5. Collector API notes

- `HTMLVideoElementAdapter` exposes **no `destroy()`**; lifecycle is managed
  internally via unload listeners. For same-element source changes (SPA title
  navigation), the supported call is `sourceChange({ videoId, title, ... })`,
  which closes the previous session and opens a new one under the new videoId.
- The licensing handshake is observable on the wire: a `licensing` POST to
  `analytics-ingress-global.bitmovin.com` returns granted/denied; on denial
  the collector silently no-ops (no console errors, no data). Per the docs,
  `localhost` is allowed by default on web licenses; other domains are added
  under Observability → Licenses → select license → "Domains / Package Names /
  Bundle Identifiers".
- Sample POSTs to `/analytics` return `204 No Content` on success.

## 6. Repo toolchain notes (JW OTT Web App)

- The `release` branch (v6.11.0) is a **yarn classic** workspace; the pnpm
  migration exists only on `develop`. Running pnpm on release 404s on internal
  workspace packages (`eslint-config-jwp`, `postcss-config-jwp`).
- Pre-commit hooks run commitlint, knip, eslint, prettier, tsc, and related
  vitest per workspace. Knip's `ignoreDependencies` is scoped per workspace —
  a root-level dependency is not covered by a `platforms/web` exemption.
- The env pipeline requires three touchpoints for a new variable:
  `platforms/web/.env` → explicit pass-through in `platforms/web/src/index.tsx`
  (`configureEnv`) → registration in `packages/common/src/env.ts` (type +
  assignment). Missing the middle step fails silently.
