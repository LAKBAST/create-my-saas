#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

usage() {
  cat <<'HELP'
Uso: npm run ci:local -- [parte]
Sin argumento (all): toda la verificación de CI, sin publicar.
Partes: cli, generated, static-site, billing, fastapi, nestjs, fastify, astro,
        nextjs, react-router, images, http, browser, models, docs, package
CI_LOCAL_TEMPLATE=backend/nestjs limita images a una plantilla.
HELP
}

section=${1:-all}
case "$section" in
  --help|-h) usage; exit 0 ;;
  all|cli|generated|static-site|billing|fastapi|nestjs|fastify|astro|nextjs|react-router|images|http|browser|models|docs|package) ;;
  *) usage >&2; exit 2 ;;
esac
if (( $# > 1 )); then usage >&2; exit 2; fi

export CI=true
if [[ ${GITHUB_ACTIONS:-} != true ]]; then
  export CI_LOCAL=1
fi
started=$SECONDS
scratch=$(mktemp -d)
postgres_container="create-my-saas-ci-${scratch##*/}-postgres"
redis_container="create-my-saas-ci-${scratch##*/}-redis"
postgres_image=postgres:17-alpine
redis_image=redis:7-alpine
new_images=()
services_started=false

remove_services() {
  if [[ $services_started == true ]]; then
    if ! docker rm -fv "$postgres_container" "$redis_container" >/dev/null 2>&1; then
      local remaining
      remaining=$(docker ps -a --filter "name=^/$postgres_container$" \
        --filter "name=^/$redis_container$" --format '{{.Names}}') || return 1
      if [[ -n $remaining ]]; then
        echo "No se pudieron eliminar los contenedores: $remaining" >&2
        return 1
      fi
    fi
    services_started=false
  fi
}

cleanup() {
  local status=$?
  remove_services || status=1
  if [[ ${GITHUB_ACTIONS:-} != true ]] && (( ${#new_images[@]} )); then
    docker image rm "${new_images[@]}" >/dev/null || status=1
  fi
  rm -rf "$scratch"
  printf '\nCI local (%s): %ds, código %s\n' "$section" "$((SECONDS - started))" "$status"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

require() {
  command -v "$1" >/dev/null || { echo "Falta instalar $1." >&2; exit 1; }
}

wait_healthy() {
  local container=$1 status
  for ((attempt=0; attempt<60; attempt++)); do
    status=$(docker inspect --format '{{.State.Health.Status}}' "$container")
    [[ $status != healthy ]] || return 0
    sleep 1
  done
  docker logs "$container" >&2
  echo "El servicio $container no está listo." >&2
  return 1
}

start_services() {
  local database=$1 image
  require docker
  remove_services
  for image in "$postgres_image" "$redis_image"; do
    if ! docker image inspect "$image" >/dev/null 2>&1; then
      docker pull "$image"
      if [[ ${GITHUB_ACTIONS:-} != true ]]; then
        new_images+=("$image")
      fi
    fi
  done
  services_started=true
  docker run -d --name "$postgres_container" -p 127.0.0.1::5432 \
    -e POSTGRES_DB="$database" -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
    --health-cmd "pg_isready -h 127.0.0.1 -U postgres -d $database" --health-interval 1s \
    --health-timeout 5s --health-retries 30 "$postgres_image" >/dev/null
  docker run -d --name "$redis_container" -p 127.0.0.1::6379 \
    --health-cmd 'redis-cli ping' --health-interval 1s --health-timeout 5s \
    --health-retries 30 "$redis_image" >/dev/null
  wait_healthy "$postgres_container"
  wait_healthy "$redis_container"
  local address
  address=$(docker port "$postgres_container" 5432/tcp)
  export E2E_POSTGRES_PORT=${address##*:}
  address=$(docker port "$redis_container" 6379/tcp)
  export E2E_REDIS_PORT=${address##*:}
  export DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:${E2E_POSTGRES_PORT}/$database"
  export REDIS_URL="redis://127.0.0.1:${E2E_REDIS_PORT}"
  export SECRET_KEY=ci-only-secret-that-is-long-enough-for-validation
  export POSTGRES_INTEGRATION_TESTS=1 REDIS_INTEGRATION_TESTS=1
}

free_port() {
  node --input-type=module -e 'import {createServer} from "node:net"; const s = createServer(); s.listen(0, () => { console.log(s.address().port); s.close(); });'
}

# Use the same matrices as the remote jobs, with no affected-path filtering.
matrix() {
  local selector=$1 key=$2
  GITHUB_OUTPUT="$scratch/matrix" node ".github/scripts/$selector.mjs" --full >/dev/null || return
  node --input-type=module - "$scratch/matrix" "$key" <<'JS' || return
import { readFileSync } from 'node:fs';
const [, , file, key] = process.argv;
const line = readFileSync(file, 'utf8').split('\n').find(line => line.startsWith(`${key}=`));
if (!line) throw new Error(`Missing matrix: ${key}`);
for (const row of JSON.parse(line.slice(key.length + 1))) {
  console.log([row.backend, row.frontend, row.features ?? row.feature ?? '-', row.product_model ?? '-', row.api_port ?? '-'].join(' '));
}
JS
  rm "$scratch/matrix"
}

filter_matrix_rows() {
  local backend frontend feature model port matched=0
  local has_feature_filter=false expected_feature=-
  if [[ ${CI_LOCAL_FEATURE+x} == x ]]; then
    has_feature_filter=true
    expected_feature=${CI_LOCAL_FEATURE}
    if [[ -z $expected_feature || $expected_feature == none ]]; then
      expected_feature=-
    fi
  fi
  while read -r backend frontend feature model port; do
    [[ -n $backend ]] || continue
    [[ -z ${CI_LOCAL_BACKEND:-} || $backend == "$CI_LOCAL_BACKEND" ]] || continue
    [[ -z ${CI_LOCAL_FRONTEND:-} || $frontend == "$CI_LOCAL_FRONTEND" ]] || continue
    if [[ $has_feature_filter == true && $feature != "$expected_feature" ]]; then
      continue
    fi
    [[ -z ${CI_LOCAL_PRODUCT_MODEL:-} || $model == "$CI_LOCAL_PRODUCT_MODEL" ]] || continue
    printf '%s %s %s %s %s\n' "$backend" "$frontend" "$feature" "$model" "$port"
    matched=1
  done
  if (( !matched )); then
    echo "Ninguna fila de la matriz coincide con los filtros." >&2
    return 1
  fi
}

cli() {
  npm run audit:public
  npm run validate:templates
  npm test
}

generate() {
  local project=$1 backend=$2 frontend=$3
  shift 3
  node packages/cli/bin/create-my-saas.js "$project" --backend "$backend" --frontend "$frontend" "$@"
}

generated() {
  local rows backend frontend feature model port project
  rows=$(matrix affected-jobs generated_projects | filter_matrix_rows)
  while read -r backend frontend feature model port; do
    project="$scratch/$backend-$frontend"
    generate "$project" "$backend" "$frontend"
    test -f "$project/.create-my-saas.json"
    grep -Fx "API_PROXY_TARGET=http://localhost:$port" "$project/frontend/.env.example"
  done <<< "$rows"
}

static_site() {
  local project="$scratch/astro-fastapi-site"
  generate "$project" fastapi astro
  test -f "$project/.create-my-saas.json"
  grep -Fx 'PUBLIC_SITE_URL=https://example.com' "$project/frontend/.env.example"
  test -f "$project/frontend/src/pages/index.astro"
  test -f "$project/backend/main.py"
}

billing() (
  require pnpm
  project="$scratch/astro-billing"
  generate "$project" fastapi astro --feature billing
  test -f "$project/frontend/src/pages/billing/index.astro"
  grep -Fx 'PUBLIC_POSTHOG_KEY=' "$project/frontend/.env.example"
  grep -F '"id": "community:astro-billing"' "$project/.create-my-saas.json"
  cd "$project/frontend"
  pnpm install --frozen-lockfile
  pnpm run check
  pnpm run build
)

# CI starts from a clean checkout. Copy current sources, including untracked
# non-ignored changes, without importing local dependencies or .env files.
copy_template() {
  local directory=$1 file
  git ls-files -z --cached --others --exclude-standard -- "$directory" | while IFS= read -r -d '' file; do
    [[ -e $file || -L $file ]] || continue
    mkdir -p "$scratch/$(dirname "$file")"
    cp -a "$file" "$scratch/$file"
  done
}

backend_checks() {
  local backend=$1 database
  case "$backend" in
    fastapi) require uv; database=app ;;
    *) require pnpm; database="${backend}_starter" ;;
  esac
  copy_template "templates/backend/$backend-starter"
  start_services "$database"
  (
    cd "$scratch/templates/backend/$backend-starter"
    case "$backend" in
      fastapi)
        export DATABASE_URL="${DATABASE_URL/postgresql:/postgresql+asyncpg:}"
        uv sync --locked
        uv run alembic upgrade heads
        uv run python -m unittest discover -s tests
        ;;
      nestjs)
        pnpm install --frozen-lockfile
        pnpm exec tsc --noEmit -p tsconfig.json
        pnpm run lint
        pnpm test --runInBand
        pnpm run migration:run
        pnpm run test:e2e --runInBand
        ;;
      fastify)
        export FRONTEND_URL=http://localhost:3000 CORS_ORIGINS=http://localhost:3000
        pnpm install --frozen-lockfile
        pnpm run typecheck
        pnpm run db:migrate
        pnpm run test
        ;;
    esac
  )
  remove_services
}

frontend_checks() (
  require pnpm
  copy_template "templates/frontend/$1-starter"
  cd "$scratch/templates/frontend/$1-starter"
  pnpm install --frozen-lockfile
  case "$1" in
    astro) pnpm run check ;;
    nextjs) pnpm run lint ;;
    react-router) pnpm run typecheck ;;
  esac
  pnpm run build
)

# Every stage a deployment uses: the final image and, in the backends, `migrate`.
images() {
  local dockerfile directory template target tag matched=0
  require docker
  for dockerfile in templates/{backend,frontend}/*-starter/Dockerfile; do
    directory=$(dirname "$dockerfile")
    template=${directory#templates/}
    template=${template%-starter}
    [[ -z ${CI_LOCAL_TEMPLATE:-} || $template == "$CI_LOCAL_TEMPLATE" ]] || continue
    matched=1
    copy_template "$directory"
    for target in runtime migrate; do
      grep -Eq "^FROM .+ AS $target\$" "$dockerfile" || continue
      echo "=== imagen $template ($target) ==="
      tag="create-my-saas-ci-${scratch##*/}-${template/\//-}-$target"
      tag=${tag,,}
      docker build --target "$target" --tag "$tag" "$scratch/$directory"
      [[ ${GITHUB_ACTIONS:-} == true ]] || new_images+=("$tag")
    done
  done
  if (( !matched )); then
    echo "Ninguna plantilla con Dockerfile coincide con CI_LOCAL_TEMPLATE." >&2
    return 1
  fi
}

e2e() {
  local kind=$1 rows backend frontend feature model port
  local args=()
  require pnpm
  if [[ $kind == models ]]; then
    rows=$(matrix affected-product-models matrix | filter_matrix_rows)
  else
    rows=$(matrix affected-jobs generated_e2e | filter_matrix_rows)
  fi
  if grep -q '^fastapi ' <<< "$rows"; then
    require uv
  fi
  if [[ $kind == browser && ${GITHUB_ACTIONS:-} != true ]]; then
    pnpm install --frozen-lockfile
    pnpm exec playwright install chromium
  fi
  while read -r backend frontend feature model port; do
    echo "=== $kind: $backend + $frontend ($feature, $model) ==="
    start_services app
    export E2E_API_PORT E2E_FRONTEND_PORT
    E2E_API_PORT=$(free_port)
    E2E_FRONTEND_PORT=$(free_port)
    args=(--backend "$backend" --frontend "$frontend")
    [[ $feature == - ]] || args+=(--feature "$feature")
    if [[ $kind == browser ]]; then
      if [[ $feature == - ]]; then feature=; fi
      E2E_BACKEND="$backend" E2E_FRONTEND="$frontend" E2E_FEATURES="$feature" pnpm run test:e2e:browser
    else
      [[ $model == - ]] || args+=(--product-model "$model" --seed-demo)
      node scripts/e2e-generated-projects.mjs "${args[@]}"
    fi
    remove_services
  done <<< "$rows"
}

run_part() {
  echo "=== $1 ==="
  case "$1" in
    cli|generated|billing|images) "$1" ;;
    static-site) static_site ;;
    fastapi|nestjs|fastify) backend_checks "$1" ;;
    astro|nextjs|react-router) frontend_checks "$1" ;;
    http|browser|models) e2e "$1" ;;
    docs) (cd website; npm ci; npm run build) ;;
    package) require pnpm; pnpm install --frozen-lockfile; npm pack --dry-run ;;
  esac
}

if [[ $section == all ]]; then
  for part in cli generated static-site billing fastapi nestjs fastify astro nextjs react-router images http browser models docs package; do
    run_part "$part"
  done
else
  run_part "$section"
fi
