FROM node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS builder

# OpenNext starts workerd during builds, which reads the system CA store.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# NEXT_PUBLIC_* values are baked into the client bundle by `next build`, so
# they MUST be set as ENV before the build step. Compose passes them as
# build args; nothing about them is secret.
ARG NEXT_PUBLIC_API_URL=http://localhost:3001
ARG NEXT_PUBLIC_LOGIN_NAME=""
ARG NEXT_PUBLIC_LOGIN_LOGO=""
ENV NEXT_PUBLIC_LOGIN_NAME=$NEXT_PUBLIC_LOGIN_NAME
ENV NEXT_PUBLIC_LOGIN_LOGO=$NEXT_PUBLIC_LOGIN_LOGO
ARG NEXT_PUBLIC_DEV_USER_ID=""
ARG NEXT_PUBLIC_DEV_TENANT_ID=""
ARG NEXT_PUBLIC_DEV_AUTH_KEY=""
ARG COGNIPLANE_ALLOW_DEV_AUTH_IN_PRODUCTION_BUILD=""
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_DEV_USER_ID=$NEXT_PUBLIC_DEV_USER_ID
ENV NEXT_PUBLIC_DEV_TENANT_ID=$NEXT_PUBLIC_DEV_TENANT_ID
ENV NEXT_PUBLIC_DEV_AUTH_KEY=$NEXT_PUBLIC_DEV_AUTH_KEY
ENV COGNIPLANE_ALLOW_DEV_AUTH_IN_PRODUCTION_BUILD=$COGNIPLANE_ALLOW_DEV_AUTH_IN_PRODUCTION_BUILD
ENV NEXT_TELEMETRY_DISABLED=1

WORKDIR /app

# Node 25 and later do not include Corepack.
RUN npm install -g corepack@0.36.0 && corepack enable

# Copy workspace manifests before source trees so `.tsx` edits reuse the
# cached `pnpm install` layer (matching backend.Dockerfile).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/frontend/package.json apps/frontend/package.json
# pnpm install builds shared-types through its prepare script.
COPY packages/shared-types packages/shared-types
# Include the bundled SharePoint workspace packages.
COPY private private/
COPY patches patches

RUN pnpm install --frozen-lockfile

COPY apps/frontend apps/frontend
# Next typechecks the host tests, which import the shared AG-UI history fixtures.
COPY test-fixtures/agui test-fixtures/agui

RUN pnpm --filter @cogniplane/frontend build

FROM node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV HOSTNAME=0.0.0.0
ENV PORT=3000

# Next's traced output contains only the server and its runtime dependencies.
# Static assets and public files are served by the standalone server too.
COPY --from=builder /app/apps/frontend/.next/standalone ./
COPY --from=builder /app/apps/frontend/.next/static ./apps/frontend/.next/static
COPY --from=builder /app/apps/frontend/public ./apps/frontend/public

# The official Node image already provides an unprivileged uid 1000 user.
# Build artifacts are world-readable, so no recursive ownership pass is needed.
USER node

EXPOSE 3000

# No wget install: Node 26 has fetch. 302→/login counts as healthy, hence <500.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/frontend/server.js"]
