#!/usr/bin/env bash
set -euo pipefail

# The job supplies Postgres and Redis on this network.
network=${SMOKE_NETWORK:?}
tag=${IMAGE_TAG:?}
backend_image="cogniplane-backend:$tag"
db_env=(
  -e DATABASE_URL=postgres://app_user:smoke-app@postgres:5432/cogniplane
  -e MAINTENANCE_DATABASE_URL=postgres://maintenance_user:smoke-maintenance@postgres:5432/cogniplane
)

docker run --rm --network none -w /app/apps/backend "$backend_image" \
  node --input-type=module -e "await import('e2b'); await import('file-type')
    const { access } = await import('node:fs/promises')
    for (const name of ['setup-code','bootstrap','create-organization','recover-owner','return','email'])
      await access('dist/scripts/auth-' + name + '.js')"

docker run --rm --network "$network" "${db_env[@]}" \
  -e MIGRATION_DATABASE_URL=postgres://postgres:postgres@postgres:5432/cogniplane \
  -e APP_USER_PASSWORD=smoke-app \
  "$backend_image" node apps/backend/dist/scripts/migrate.js

containers=()
cleanup() {
  local status=$?
  for container in "${containers[@]}"; do
    if (( status != 0 )); then docker logs --tail 100 "$container" || true; fi
    docker rm -f "$container" > /dev/null
  done
}
trap cleanup EXIT
backend=$(docker run -d --network "$network" "${db_env[@]}" \
  -e AUTH_MODE=jwt -e REDIS_URL=redis://redis:6379 \
  -e JWT_SECRET=smoke-only-local-jwt-signing-secret \
  -e DATA_ENCRYPTION_SECRET=smoke-only-local-data-encryption-secret \
  -e API_HOST=127.0.0.1 \
  -e ARTIFACT_STORAGE_ROOT=/var/lib/cogniplane/artifacts -e SKILL_BUNDLE_STORAGE_ROOT=/var/lib/cogniplane/skills \
  "$backend_image")
containers+=("$backend")
frontend=$(docker run -d --network "$network" "cogniplane-frontend:$tag")
containers+=("$frontend")

probe() {
  docker exec "$1" node --input-type=module -e '
    import { setTimeout } from "node:timers/promises";
    const url = process.argv[1];
    for (let attempt = 0; attempt < 45; attempt++) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
        if (response.ok) {
          console.log(url + " returned " + response.status);
          process.exit(0);
        }
      } catch { /* The server may still be starting. */ }
      await setTimeout(1000);
    }
    throw new Error("Server did not become ready at " + url);
  ' "$2"
}
probe "$backend" http://127.0.0.1:3001/ready
probe "$frontend" http://127.0.0.1:3000/login
