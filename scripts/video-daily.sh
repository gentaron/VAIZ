#!/usr/bin/env bash
set -euo pipefail
: "${VAIZ_RELEASE_TOKEN:?}" "${LINEAR_API_KEY:?}" "${OPENROUTER_API_KEY:?}"
: "${CF_ACCOUNT_ID:?}" "${CF_API_TOKEN:?}"
[[ ! -e out ]] || { echo 'Use a fresh checkout without out/' >&2; exit 1; }
release_token=$VAIZ_RELEASE_TOKEN
unset VAIZ_RELEASE_TOKEN INSTABOX_API_KEY
export RUN_URL=${CIRCLE_BUILD_URL:-${RUN_URL:-}}
work=$(mktemp -d)
npm install --prefix "$work" "$(node -p "require('./package.json').packageManager")"
export PATH="$work/node_modules/.bin:$PATH"
bun install --frozen-lockfile
trap 'bun run scripts/video/notify-failure.mjs || true' ERR
GITHUB_OUTPUT="$work/plan" bun run video:plan
if grep -qx 'found=false' "$work/plan"; then exit 0; fi
grep -qx 'found=true' "$work/plan"
test -s out/plan.json

# Install the render stack only after a brief has been selected.
admin=()
if (( EUID != 0 )); then admin=(sudo -n); fi
"${admin[@]}" apt-get update -qq
"${admin[@]}" env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  ffmpeg fonts-noto-cjk fontconfig python3-venv
python3 -m venv "$work/tts"
export PYTHON_BIN="$work/tts/bin/python"
"$PYTHON_BIN" -m pip install edge-tts
for step in images tts render validate qa; do
  export FAILED_STEP="video:$step"
  bun run "$FAILED_STEP"
done
export FAILED_STEP=video:publish
GITHUB_TOKEN=$release_token GITHUB_REPOSITORY=gentaron/VAIZ bun run video:publish
