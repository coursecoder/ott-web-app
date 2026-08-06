// platforms/web/src/otel.ts
// Browser-side OpenTelemetry: document load + fetch spans -> OTel Collector.
// Gated on APP_OTEL_EXPORTER_URL so builds without it are unaffected
// (same pattern as the Bitmovin analytics key gate in Player.tsx).
import { trace, context, SpanStatusCode } from '@opentelemetry/api';
import { WebTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-web';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { ZoneContextManager } from '@opentelemetry/context-zone';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { DocumentLoadInstrumentation } from '@opentelemetry/instrumentation-document-load';
import { FetchInstrumentation } from '@opentelemetry/instrumentation-fetch';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { LoggerProvider, BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import env from '@jwp/ott-common/src/env';

export const initOtel = () => {
  const exporterUrl = env.APP_OTEL_EXPORTER_URL;
  console.info('[otel] exporter url:', exporterUrl || '(not set — skipping init)');
  if (!exporterUrl) return;

  const provider = new WebTracerProvider({
    resource: resourceFromAttributes({
      'service.name': 'ott-o11y-lab-web',
      'deployment.environment': 'gke-demo',
    }),
    spanProcessors: [
      new BatchSpanProcessor(
        new OTLPTraceExporter({ url: exporterUrl }), // e.g. http://<COLLECTOR_IP>:4318/v1/traces
      ),
    ],
  });

  provider.register({ contextManager: new ZoneContextManager() });

  // --- Logs pipeline: same collector, /v1/logs path ---
  const logsUrl = exporterUrl.replace('/v1/traces', '/v1/logs');
  console.warn('[otel] logs url is:', logsUrl);

  const logExporter = new OTLPLogExporter({
    url: logsUrl,
    headers: {}, // explicit empty headers — some browser builds need this present
    concurrencyLimit: 1,
  });
  const logProcessor = new BatchLogRecordProcessor({ exporter: logExporter });
  const loggerProvider = new LoggerProvider({
    resource: resourceFromAttributes({
      'service.name': 'ott-o11y-lab-web',
      'deployment.environment': 'gke-demo',
    }),
    processors: [logProcessor],
  });
  logs.setGlobalLoggerProvider(loggerProvider);

  registerInstrumentations({
    instrumentations: [
      new DocumentLoadInstrumentation(),
      new FetchInstrumentation({
        // Capture media/manifest/API calls; ignore the OTLP endpoint itself
        ignoreUrls: [/v1\/traces/],
        applyCustomAttributesOnSpan: (span, _request, result) => {
          const status = (result as Response)?.status;
          if (status && status >= 400) {
            span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${status}` });
          }
        },
      }),
    ],
  });

  const tracer = trace.getTracer('ott-o11y-lab-player');
  const logger = logs.getLogger('ott-o11y-lab-player');
  window.addEventListener('ott:player-error', (e) => {
    console.warn('[otel received player-error]', (e as CustomEvent).detail); // <-- temporary probe
    const detail = (e as CustomEvent).detail ?? {};
    const span = tracer.startSpan('player.error', {
      attributes: {
        'player.error.code': detail.code,
        'player.error.message': detail.message,
        'page.path': detail.path,
      },
    });
    span.setStatus({ code: SpanStatusCode.ERROR, message: detail.message ?? 'player error' });
    span.addEvent('jw.error', { code: detail.code, message: detail.message });
    console.warn('[otel] emitting log now');
    logger.emit({
      severityNumber: SeverityNumber.ERROR,
      severityText: 'ERROR',
      body: `Playback failed: ${detail.message ?? 'unknown'} (code ${detail.code ?? 'n/a'})`,
      attributes: {
        'player.error.code': detail.code,
        'page.path': detail.path,
      },
      context: trace.setSpanContext(context.active(), span.spanContext()),
    });
    console.warn('[otel] emit done, forcing flush');
    loggerProvider
      .forceFlush()
      .then(() => console.warn('[otel] flush complete'))
      .catch((err) => console.error('[otel] flush FAILED:', err));
    span.end();
  });

  // Chaos detection via the DOM: JW renders an error overlay when playback
  // fails. Watching for it is player-agnostic and event-timing-proof — it
  // observes the visible outcome, the one signal guaranteed to appear.
  const errorObserver = new MutationObserver(() => {
    const overlay = document.querySelector('.jw-error-msg, .jw-state-error');
    if (overlay && !overlay.hasAttribute('data-otel-seen')) {
      overlay.setAttribute('data-otel-seen', 'true'); // fire once per error
      const span = tracer.startSpan('media.playback.error', {
        attributes: {
          'error.source': 'jw-error-overlay',
          'error.text': overlay.textContent?.slice(0, 200) ?? '',
          'page.path': window.location.pathname,
        },
      });
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'media playback error' });
      span.addEvent('jw.error', { 'error.text': overlay.textContent?.slice(0, 200) ?? '' });
      span.end();
      console.warn('[media error span created via DOM observer]');
    }
  });
  errorObserver.observe(document.body, { childList: true, subtree: true });
};
