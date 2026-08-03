#!/bin/bash
# Phase 2.1 — Workload Identity: let the collector write to Cloud Trace/Monitoring
# without any service account keys. Run once. Autopilot has WI enabled by default.
set -e
PROJECT=ott-o11y-lab

# Google service account the collector will act as
gcloud iam service-accounts create otel-collector \
  --display-name="OTel Collector" --project=$PROJECT

echo "Waiting for IAM propagation..."
for i in {1..10}; do
  if gcloud iam service-accounts describe \
       otel-collector@$PROJECT.iam.gserviceaccount.com >/dev/null 2>&1; then
    echo "Service account ready."
    break
  fi
  echo "  not yet visible (attempt $i), retrying in 10s..."
  sleep 10
done

# Permissions: write traces + metrics
gcloud projects add-iam-policy-binding $PROJECT \
  --member="serviceAccount:otel-collector@$PROJECT.iam.gserviceaccount.com" \
  --role="roles/cloudtrace.agent"
gcloud projects add-iam-policy-binding $PROJECT \
  --member="serviceAccount:otel-collector@$PROJECT.iam.gserviceaccount.com" \
  --role="roles/monitoring.metricWriter"

# Bind the Kubernetes service account (created by collector.yaml) to the GSA
gcloud iam service-accounts add-iam-policy-binding \
  otel-collector@$PROJECT.iam.gserviceaccount.com \
  --role="roles/iam.workloadIdentityUser" \
  --member="serviceAccount:$PROJECT.svc.id.goog[default/otel-collector]"

echo "Workload identity configured. Now: kubectl apply -f collector.yaml"
