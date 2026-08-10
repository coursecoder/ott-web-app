# Deploying and Observing an OTT Streaming App on GKE

An end-to-end observability lab: a containerized OTT video streaming application deployed to GKE Autopilot, instrumented with OpenTelemetry, and observed through Google Cloud's native telemetry stack — with deliberate failure injection to exercise the full diagnostic workflow.

**Why this exists.** This lab demonstrates a complete observability practice: instrumenting a real application with OpenTelemetry, exporting traces and correlated logs to a managed backend, building a signals-based dashboard, generating realistic traffic, injecting failures, and — importantly — reasoning honestly about *which* signals matter for *this* workload.

---

## Contents

- [Architecture](#architecture)
- [Observability model](#observability-model)
- [Part 1 — Containerize and deploy](#part-1--containerize-and-deploy)
- [Part 2 — Instrument with OpenTelemetry](#part-2--instrument-with-opentelemetry)
- [Part 3 — Build the dashboard](#part-3--build-the-dashboard)
- [Part 4 — Generate sustained traffic](#part-4--generate-sustained-traffic)
- [Part 5 — Inject failures and read the signals](#part-5--inject-failures-and-read-the-signals)
- [Findings](#findings)
- [What I would do differently](#what-i-would-do-differently)
- [Repository layout](#repository-layout)

---

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│  Playwright viewer bots                                     │
│  (headless Chromium, auto-discovery, sustained loops)       │
└────────────────────────┬────────────────────────────────────┘
                         │  HTTP
                         ▼
┌─────────────────────────────────────────────────────────────┐
│  GKE Autopilot — ott-o11y-cluster (us-east1)                │
│                                                             │
│   ┌──────────────────────────────────────────────┐          │
│   │  OTT app (JW Player fork, nginx-served SPA)   │          │
│   │  • OTel Web SDK — traces + custom error spans │          │
│   │  • OTel Logs SDK — trace-correlated logs      │          │
│   │  • Workload Identity → GCP telemetry APIs     │          │
│   └──────────────────────────────────────────────┘          │
│                                                             │
│   OTel Collector (DaemonSet-adjacent Deployment)           │
│   Service → Global External HTTP(S) Load Balancer          │
└────────────────────────┬────────────────────────────────────┘
                         │
      ┌──────────────────┼──────────────────┐
      ▼                  ▼                  ▼
┌───────────┐     ┌─────────────┐    ┌──────────────┐
│Cloud Trace│     │Cloud Logging│    │Cloud Monitor.│
│  spans +  │     │  correlated │    │ GKE infra +  │
│ error     │     │  log records│    │ log-derived  │
│ spans     │     │             │    │ error metric │
└───────────┘     └─────────────┘    └──────────────┘
                         │
                         ▼
              ┌─────────────────────┐
              │  Custom dashboard   │
              └─────────────────────┘
```

**Stack**

| Layer | Technology |
|---|---|
| Application | JW Player OTT reference app (forked), static SPA served by nginx |
| Build | Docker (multi-stage), Google Cloud Build |
| Registry | Artifact Registry |
| Runtime | GKE Autopilot — `ott-o11y-cluster`, `us-east1` |
| Instrumentation | OpenTelemetry Web SDK (traces + custom spans), OTel Logs SDK |
| Telemetry pipeline | OpenTelemetry Collector (`contrib` image) |
| Auth | Workload Identity (no service-account keys) |
| Backends | Cloud Trace, Cloud Logging, Cloud Monitoring |
| Load generation | Playwright (headless Chromium) |

---

## Observability model

The dashboard is organized around the signals that matter for a streaming
application. It draws on the **golden signals** framing (latency, traffic,
errors, saturation) but deliberately does not force every signal to be equally
prominent — a point developed in [Part 5](#part-5--inject-failures-and-read-the-signals)
and [Findings](#findings).

| Signal | Where it comes from here |
|---|---|
| Latency | OTel span durations (document load, resource fetch) — LB total latency, p95 |
| Traffic | Request rate from bot-driven sessions (LB `request_count`) |
| Errors | Custom OTel error spans (`player.error`, `media.playback.error`) + trace-correlated log records + a log-derived error metric |
| Saturation | Container memory (`used_bytes`), `restart_count`, CPU utilization |

**A note on the signal set.** Latency, traffic, and errors are captured at the
*application* layer (browser-emitted OTel) as well as the *infrastructure* layer
(GKE / load balancer). Metrics are a mix of platform-provided infrastructure
metrics and a **log-derived error metric** built from the correlated logs — the
application itself does not emit OpenTelemetry *metrics* directly (that is noted
as future work). This distinction — platform-provided vs. log-derived vs.
code-emitted metrics — is itself part of the lesson.

**Autopilot constraint.** GKE Autopilot abstracts nodes away and provisions
capacity on demand, so node-level saturation is not directly reachable. All
resource observation in this lab is at the **container** level.

---

## Part 1 — Containerize and deploy

The upstream JW Player OTT app is a static single-page application. It was
forked, containerized with a multi-stage Docker build (Node build stage → nginx
serving stage on port 8080), and deployed to Autopilot.

**Build.** Because the build machine is Apple Silicon (arm64) and GKE nodes are
amd64, images are built with **Cloud Build** rather than local Docker — Cloud
Build compiles natively on amd64 and pushes straight to Artifact Registry. This
also sidesteps a class of "no match for platform in manifest" pull failures.

```bash
gcloud builds submit --tag \
  us-east1-docker.pkg.dev/$PROJECT_ID/ott-o11y-repo/ott-o11y-lab:$TAG .
```

Build-time configuration is baked in via Docker `ARG`/`ENV` so the image is
self-sufficient (no reliance on uncommitted local env files):

- `MODE=dev` — selects the public demo app config (an internal-only default
  would render an "invalid config" screen)
- `APP_ENABLED_LANGUAGES=en,es` — required at build time or i18next throws
  "default language is not enabled"
- `APP_OTEL_EXPORTER_URL` — the collector endpoint; the logs URL is derived
  from it in code

**Cluster**

```bash
gcloud container clusters create-auto ott-o11y-cluster \
  --region us-east1 --project $PROJECT_ID
```

**Deploy**

```bash
kubectl apply -f k8s/deployment.yaml
kubectl apply -f k8s/service-ingress.yaml
```

Autopilot enforces a pod resource floor and rejects manifests that omit resource
requests. The app is served over a Global External HTTP(S) Load Balancer
provisioned by a GKE Ingress; the managed TLS certificate was deferred for the
initial deploy to avoid DNS-provisioning latency.

---

## Part 2 — Instrument with OpenTelemetry

Instrumentation is **browser-side**, which is the correct choice for a static
SPA: the events that matter to a streaming viewer — page load, resource fetch,
and playback failure — happen in the client. Server-side instrumentation of an
nginx-served static app would reveal almost nothing about viewer experience.

### Traces

Auto-instrumentation (`DocumentLoadInstrumentation`, `FetchInstrumentation`)
covers page load and resource fetches. On top of that, custom spans capture the
failures that correspond to viewer-perceived quality:

| Span | What it captures |
|---|---|
| `player.error` | Playback failure via the player's error event, with error code (e.g. JW 224003) and page context as attributes |
| `media.playback.error` | Same failure caught independently via a DOM MutationObserver on the player's error overlay |

**Why two capture paths.** The player's error event and a DOM observer both
detect the failure, redundantly. This came out of a real debugging finding: the
media failure occurs in the browser's native media element and in JW's internal
error handling, *not* in a `fetch()` call — so fetch instrumentation alone never
sees it. Capturing at the event layer *and* the rendered-outcome (DOM) layer
guarantees the failure is recorded regardless of how the player surfaces it.

Both error spans carry `SpanStatusCode.ERROR` and a `jw.error` span event, so
the failure detail is visible directly in the trace.

### Correlated logs

Log records are emitted through the **OTel Logs SDK** (not `console.log`), and
emitted *within the active span's context*, so each log carries the span's
`trace_id` and `span_id`. This is what makes the diagnostic workflow work end to
end: an error span in Cloud Trace links directly, via the **View Logs** action,
to the exact log line emitted inside it — no timestamp-guessing across two
consoles.

Two collector-side details were required to land logs in Cloud Logging:

- a `logs` pipeline on the Collector (mirroring the `traces` pipeline), and
- `default_log_name` set on the `googlecloud` exporter's `log` config — Cloud
  Logging mandates a log name, whereas Cloud Trace has no equivalent. (A small
  but real asymmetry between the two backends.)

### Authentication

Workload Identity binds the Kubernetes service account to a GCP service account
holding `roles/cloudtrace.agent`, `roles/monitoring.metricWriter`, and
`roles/logging.logWriter`. No service-account keys are mounted, stored, or
committed anywhere in this repo.

```bash
gcloud iam service-accounts add-iam-policy-binding $GSA_EMAIL \
  --role roles/iam.workloadIdentityUser \
  --member "serviceAccount:$PROJECT_ID.svc.id.goog[default/$KSA_NAME]"
```

---

## Part 3 — Build the dashboard

A custom Cloud Monitoring dashboard, organized to tell an infrastructure-vs-
application story.

| Widget | Signal | Source |
|---|---|---|
| Request rate | Traffic | LB `request_count` |
| Latency (p95) | Latency | LB `total_latencies` |
| Log entries by severity | Errors / context | Cloud Logging |
| Error spans (table) | Errors | Cloud Trace (`player.error` spans) |
| Playback errors | Errors | Log-derived metric (`playback_errors`, counter) |
| Container memory (`used_bytes`) | Saturation | GKE container metric |
| Container restart count | Saturation | GKE container metric |

The **Playback errors** widget is a log-based metric: a counter derived from
`severity=ERROR` logs under `logName=".../ott-o11y-lab-web"`. It converts
"errors buried in logs" into a first-class, chartable, alertable metric — the
bridge from logs to metrics without instrumenting OTel metrics in code.

**On `used_bytes` vs. `limit_utilization`.** The container memory widget uses
`used_bytes` rather than `limit_utilization` — on this Autopilot cluster the
utilization ratio metric did not populate for the app container, while raw used
bytes did. Verifying which metric actually reports *before* building a widget on
it is a small but repeated discipline throughout this lab.

Dashboard configuration is committed at `dashboards/` so it can be recreated:

```bash
gcloud monitoring dashboards create --config-from-file=dashboards/ott-o11y-dashboard.json
```

---

## Part 4 — Generate sustained traffic

Real telemetry needs real traffic. Playwright bots drive headless Chromium
sessions against the deployed service in sustained loops.

**Auto-discovery.** Bots resolve the LoadBalancer IP at runtime from the cluster
(`kubectl get ingress ott-o11y-ingress -o jsonpath=...`), falling back to
localhost, so the harness survives redeploys and cluster rebuilds without edits.
A `OTT_BASE` environment variable overrides the target for local testing.

**Sustained loops.** Each bot runs continuous play sessions for a set duration
(`RUN_MINUTES`) rather than firing once and exiting — 5 concurrent bots, each
cycling through fresh sessions of 45–150s, produce a continuous signal on the
dashboard from a modest, laptop-friendly concurrency. One title is loaded with a
`chaos=manifest` parameter, so a fraction of sessions organically hit a broken
media source — realistic mixed traffic, mostly healthy with intermittent
failures.

```bash
node bots/viewers.mjs
# or, to target localhost:
OTT_BASE=http://localhost:8080 node bots/viewers.mjs
```

---

## Part 5 — Inject failures and read the signals

Two kinds of failure are exercised, and they teach opposite lessons about where
signals live.

### Failure — Application error (broken media source)

A `chaos=manifest` query parameter rewrites the video source to a non-existent
file, so the player fails with error 224003 ("cannot be played"). This is the
failure the custom instrumentation was built to catch, and it exercises the full
diagnostic chain: **error span → correlated log → root cause**, plus the
log-derived `playback_errors` metric on the dashboard.

**The key finding — infrastructure metrics stay green during an application
outage.** During chaos, the load balancer's `response_code_class` shows **no
4xx/5xx**. The reason: the broken media fetch goes to a third-party CDN, not to
this app's load balancer. The LB serves the app's page successfully (200) every
time — the failure is downstream, outside this infrastructure, invisible to
infrastructure metrics.

This is the central lesson of the lab: **infrastructure metrics reported
healthy during a complete playback failure. Only application-level custom
instrumentation caught it.** A dashboard built solely on platform metrics would
have shown all-green while every viewer's video was broken. This is why
user-experience observability requires instrumenting the application at the
boundary where the failure actually lives.



---

## Findings

**Baseline.** At steady state under ~5 concurrent bot sessions: request rate in
the low single-digits/sec, p95 LB latency in the low hundreds of ms, container
memory flat at ~5–10 MiB, zero restarts, error rate at zero absent chaos.

**Application error (chaos).** Broken-media sessions produced `player.error` and
`media.playback.error` spans (ERROR status, `jw.error` events carrying code
224003), trace-correlated ERROR logs in Cloud Logging, and a visible rise in the
log-derived `playback_errors` metric. A single chaos trigger produces multiple
error spans, because the player retries the broken source and multiple error
events fire — captured deliberately as every-event rather than
every-logical-failure (see design note below).

**Infrastructure blindness.** Throughout the application outage, LB metrics
showed 100% 2xx and normal latency. The failure was visible *only* in the
application-level signals. This is the lab's headline result.

**Diagnostic walkthrough.** A representative incident: a cluster of
`player.error` spans appears in Cloud Trace at a given timestamp → opening one
span shows error code 224003 and the page path in its attributes and a
`jw.error` event → the span's **View Logs** action resolves, via shared
`trace_id`, to the correlated `Playback failed...` log line in Cloud Logging.
Symptom to root cause without leaving the trace, and without correlating
timestamps by hand. This single worked example is the payoff of the correlated-
logs work.

**Design note — error span cardinality.** One chaos trigger yields several error
spans because (a) the player retries the broken source, firing its error event
repeatedly, and (b) multiple error listeners and a DOM observer capture the same
failure. This is kept intentionally: capturing raw events is truthful telemetry;
deduplication is a downstream query/dashboard concern. You can always aggregate
captured events, but you cannot recover events you never emitted.

**Operational note — Autopilot node consolidation.** Pods were observed cycling
without any manual action. Cluster events traced it to Autopilot draining and
deleting an underused node after a load test, rescheduling pods, with the load
balancer auto-following — zero restarts, no downtime. Normal managed-node
behavior, distinguished from a fault by reading the event stream.

---

## What I would do differently

A few honest threads, some of which are natural next iterations:

- **Emit OpenTelemetry metrics from the app.** Metrics here are platform-provided
  or log-derived; the app emits no OTel metrics directly. A browser
  `MeterProvider` plus a collector metrics pipeline would add a
  `media_playback_errors_total` counter or a time-to-first-frame histogram —
  application-level metrics the platform cannot see, closing the loop from
  "errors in traces" to "errors as a first-class alertable metric."
- **Codify the infrastructure as Terraform.** The environment was built by hand
  (deliberately, to understand each piece). Capturing it as Terraform —
  cluster, Artifact Registry, IAM, collector — would make it reproducible and
  destroyable in one command.
- **Define SLOs.** The dashboard shows signals but sets no objectives. Cloud
  Monitoring SLOs with error budgets on the `playback_errors` metric would turn
  signals into commitments.
- **Structured load profiles.** Playwright is good at realistic sessions but
  imprecise at load shaping. k6 would give finer control over concurrency ramps.

---

## Repository layout

```
.
├── platforms/web/            # Forked OTT app (yarn-workspaces monorepo)
│   └── src/otel.ts           # OTel setup: traces, custom error spans, log correlation
├── packages/ui-react/
│   └── src/components/Player/Player.tsx   # player error-event capture → CustomEvent bridge
├── k8s/
│   ├── deployment.yaml
│   └── service-ingress.yaml
├── phase2/                   # OTel Collector + Workload Identity
│   ├── collector.yaml
│   └── workload-identity.sh
├── bots/                     # Playwright viewer harness (auto-discovery, sustained loops)
├── dashboards/               # Cloud Monitoring dashboard JSON
├── Dockerfile                # multi-stage: Node build → nginx serve
├── .dockerignore
└── README.md
```

---

## Running it yourself

**Prerequisites:** a GCP project with billing enabled; `gcloud` authenticated;
`kubectl`; Node.js 20+; and the Cloud Build, Artifact Registry, Cloud Trace,
Cloud Logging, and Cloud Monitoring APIs enabled.

```bash
# 1. Build and push (Cloud Build → amd64, avoids arm64 mismatch)
gcloud builds submit --tag \
  us-east1-docker.pkg.dev/$PROJECT_ID/ott-o11y-repo/ott-o11y-lab:latest .

# 2. Create cluster
gcloud container clusters create-auto ott-o11y-cluster --region us-east1

# 3. Configure Workload Identity + deploy the collector
./phase2/workload-identity.sh
kubectl apply -f phase2/collector.yaml

# 4. Deploy the app
kubectl apply -f k8s/

# 5. Create the dashboard
gcloud monitoring dashboards create --config-from-file=dashboards/ott-o11y-dashboard.json

# 6. Generate traffic
node bots/viewers.mjs
```

**Teardown** — Autopilot bills for requested pod resources and the load balancer
bills separately, so delete the cluster when done:

```bash
kubectl delete -f k8s/ -f phase2/collector.yaml
gcloud container clusters delete ott-o11y-cluster --region us-east1
```