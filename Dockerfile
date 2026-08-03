# --- Stage 1: Build the OTT web app (JW Player monorepo fork) ---
FROM node:20-alpine AS build
WORKDIR /app

# Headroom for the vite build (large vendor bundle + sourcemaps + PWA)
ENV NODE_OPTIONS=--max-old-space-size=4096

# Copy the whole workspace; exclusions live in .dockerignore
COPY . .

RUN yarn install --frozen-lockfile --network-timeout 600000

# MODE selects which ini config gets baked in (ini/.webapp.<mode>.ini,
# falling back to ini/templates/). Override: --build-arg MODE=jwdev
ARG MODE=dev
ENV MODE=${MODE}
ARG APP_DEFAULT_LANGUAGE=en
ARG APP_ENABLED_LANGUAGES=en,es
ENV APP_DEFAULT_LANGUAGE=${APP_DEFAULT_LANGUAGE}
ENV APP_ENABLED_LANGUAGES=${APP_ENABLED_LANGUAGES}
ARG APP_OTEL_EXPORTER_URL=http://34.138.156.77:4318/v1/traces
ENV APP_OTEL_EXPORTER_URL=${APP_OTEL_EXPORTER_URL}
ARG APP_BITMOVIN_ANALYTICS_KEY=5eabc2cc-69b3-4bad-ad15-509080162760
ENV APP_BITMOVIN_ANALYTICS_KEY=${APP_BITMOVIN_ANALYTICS_KEY}

RUN yarn --cwd platforms/web build

# --- Stage 2: Serve with nginx ---
FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
# Build output lands at platforms/web/build/public (per vite.config outDir)
COPY --from=build /app/platforms/web/build/public /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://localhost:8080/healthz || exit 1
