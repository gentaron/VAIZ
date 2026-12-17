#!/usr/bin/env bash
# Run from repository root. Never pass credentials or mount the repository.
set -euo pipefail
node security/release-check.mjs "$@"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/assets"
for file in "$@"; do cp -R --parents -- "$file" "$tmp/assets/"; done
chmod -R a+rX "$tmp/assets"
git init -q "$tmp/tool"
git -C "$tmp/tool" fetch -q --depth=1 https://github.com/huangzhuzhu75-bit/ShipArmor.git 7e23c3b1247fc99a56a7a769057463b520241214
git -C "$tmp/tool" checkout -q --detach 7e23c3b1247fc99a56a7a769057463b520241214
(cd "$tmp/tool" && GOWORK=off GOPROXY=off GOTOOLCHAIN=local CGO_ENABLED=0 go build -trimpath -o "$tmp/shiparmor" ./cmd/shiparmor)
# No network, workspace, secrets or writable host volume for the scanner.
printf 'FROM scratch\nCOPY shiparmor /shiparmor\nENTRYPOINT ["/shiparmor"]\n' > "$tmp/Dockerfile"
rm -rf "$tmp/tool"
echo assets > "$tmp/.dockerignore"
image=$(docker build -q "$tmp")
scan() {
  timeout 120 docker run --rm --network none --read-only --cap-drop ALL --pids-limit 64 --memory 1g \
    --user 65534:65534 --security-opt no-new-privileges --tmpfs /tmp:rw,noexec,size=32m \
    -v "$tmp/assets:/assets:ro" "$image" "$@" >"$tmp/report" 2>&1 || { echo "ShipArmor $1 failed"; return 1; }
  test -s "$tmp/report"
  echo "ShipArmor $1 complete"
}
scan recon /assets --profile auto --pii-gate --format sarif
scan ship /assets --vault /tmp/vault --json
