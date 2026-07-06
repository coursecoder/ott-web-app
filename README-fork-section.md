# About this fork — Bitmovin Observability integration demo

> **Upstream:** [jwplayer/ott-web-app](https://github.com/jwplayer/ott-web-app),
> branched from the `release` branch at **v6.11.0** for a reproducible foundation.
> Everything below this section is the original project README.

This fork instruments the JW Player OTT Web App with **Bitmovin Observability**
using the player-agnostic `HTMLVideoElementAdapter` (element-level collector).
(Bitmovin's product is named Observability; the collector package and its APIs
retain the legacy `analytics` naming, which is preserved wherever code is
referenced.) It demonstrates that Bitmovin's observability pipeline can observe
playback on a third-party player with no dedicated adapter — sessions, QoE
metrics, persistent viewer identity, and failure detection — and documents
precisely where the element-level approach hits its fidelity ceiling versus the
Bitmovin Player's integrated analytics. See [FINDINGS.md](./FINDINGS.md) for
the technical write-up.

## What was added

- **Observability integration** (`packages/ui-react/src/components/Player/Player.tsx`):
  attaches the Bitmovin collector to the `<video>` element JW Player renders,
  on the player's `ready` event. SPA title navigation is handled via the
  adapter's `sourceChange()` API so each title reports as its own session
  under its own `videoId`.
- **Persistent viewer identity**: a localStorage-backed `customUserId`
  (`viewer-XXXXX`) so one browser accumulates a session history like a real
  logged-in subscriber. Different browser profiles act as different viewers.
- **Env plumbing**: `APP_BITMOVIN_ANALYTICS_KEY` wired through the app's
  three-step env pipeline (`.env` → `index.tsx` `configureEnv` → `env.ts`).
- **Failure injection**: append `&chaos=manifest` to any watch URL to force a
  fatal playback failure on demand (the source list is reduced to a single
  broken progressive URL — see FINDINGS.md for why manifest-only corruption
  is silently rescued by JW's source failover).
- **Traffic generator** (`bots/`): a Playwright script that runs staggered
  headless viewing sessions against the local app, each with a distinct
  viewer identity, producing realistic audience and completion distributions
  in the dashboard. Uses the branded `chrome` channel (H.264 support) with
  autoplay enabled.

## Running it

```bash
yarn                    # release branch uses yarn classic, NOT pnpm
# add your key to platforms/web/.env:
#   APP_BITMOVIN_ANALYTICS_KEY=<your Observability license key>
# (dashboard: Observability -> Licenses -> select license -> "Observability Key")
yarn web start          # http://localhost:8080
```

`localhost` is allowed by default on web licenses. If you deploy elsewhere,
add the domain under Observability → Licenses → select the license → "Domains /
Package Names / Bundle Identifiers". The same license page holds the Time Zone
setting (see FINDINGS.md §4 before trusting it) and the impressions quota.

Play any title and the session appears in the Bitmovin dashboard
(Observability → Sessions) within a couple of minutes.

**Bots:** `node bots/smoke.mjs` to verify the environment, then
`node bots/viewers.mjs` with the dev server running. Start with ~15 sessions;
each bot is a full Chrome instance. Note that trial licenses meter
**impressions** (e.g., 5,000 on the default license — visible on the license
page), and every bot session consumes them, so size bot runs with the quota
in mind.

**Failure demo:** copy a working watch URL and append `&chaos=manifest`
(note `&`, not a second `?`). The same title plays cleanly without the param —
useful for a healthy/broken side-by-side.

## Known limitations (by design of the element-level approach)

- Errors originating in JW's player layer (e.g., manifest fetch failures over
  MSE) are invisible to the element-level collector; forced failures are
  detected but may ship without an error code due to element teardown races.
- The adapter has no public destroy; on SPA navigation its listeners persist
  until the video element is torn down.
- Bot traffic originates from one machine, so geo views will cluster on a
  single location.

These limitations are the demonstration: they map exactly to what the
Bitmovin Player's integrated analytics adds.
