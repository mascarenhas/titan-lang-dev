#!/usr/bin/env bash
# Builds the validation-profile `titan-gpu` playground provider (`gpu.a.gz`,
# `gpu_catalog.bin`, `gpu.lock.json`) from a clean, pinned `titan-gpu` checkout
# against a built Titan `playground-sdk` validation bundle and a built
# `titan-cui` validation playground provider (`--cui-provider`).
#
# Usage:
#   scripts/build-gpu-playground-provider.sh \
#     --titan-src <titan-checkout> \
#     --prefix <validation-prefix> \
#     --titan-bundle <PLAYGROUND_OUT> \
#     --cui-provider <CUI_PROVIDER_OUT> \
#     --gpu-dir <titan-gpu-checkout> \
#     --gpu-revision <40-hex-sha> \
#     --out <PROVIDER_OUT> \
#     [--work <scratch-dir>]
set -euo pipefail

titan_src=""
prefix=""
titan_bundle=""
cui_provider=""
gpu_dir="${TITAN_GPU_DIR:-}"
gpu_revision=""
out=""
work=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --titan-src) titan_src="$2"; shift 2 ;;
    --prefix) prefix="$2"; shift 2 ;;
    --titan-bundle) titan_bundle="$2"; shift 2 ;;
    --cui-provider) cui_provider="$2"; shift 2 ;;
    --gpu-dir) gpu_dir="$2"; shift 2 ;;
    --gpu-revision) gpu_revision="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --work) work="$2"; shift 2 ;;
    *) echo "build-gpu-playground-provider: unknown option $1" >&2; exit 2 ;;
  esac
done

for pair in \
  "titan-src:$titan_src" \
  "prefix:$prefix" \
  "titan-bundle:$titan_bundle" \
  "cui-provider:$cui_provider" \
  "gpu-dir:$gpu_dir" \
  "gpu-revision:$gpu_revision" \
  "out:$out"; do
  name="${pair%%:*}"
  val="${pair#*:}"
  if [ -z "$val" ]; then
    echo "build-gpu-playground-provider: missing --$name" >&2
    exit 2
  fi
done

if ! [[ "$gpu_revision" =~ ^[0-9a-f]{40}$ ]]; then
  echo "build-gpu-playground-provider: --gpu-revision must be a 40-hex lowercase commit SHA, got '$gpu_revision'" >&2
  exit 1
fi

titan_src="$(realpath "$titan_src")"
prefix="$(realpath "$prefix")"
titan_bundle="$(realpath "$titan_bundle")"
cui_provider="$(realpath "$cui_provider")"
gpu_dir="$(realpath "$gpu_dir")"
out="$(realpath -m "$out")"

head_sha="$(git -C "$gpu_dir" rev-parse HEAD 2>/dev/null || true)"
if [ "$head_sha" != "$gpu_revision" ]; then
  echo "build-gpu-playground-provider: $gpu_dir HEAD is '$head_sha', expected '$gpu_revision'" >&2
  exit 1
fi

dirty="$(git -C "$gpu_dir" status --porcelain -- \
  src/gpu web/gpu-webgl.d.ts web/gpu-webgl.bindings.mjs ':(glob)LICENSE*')"
if [ -n "$dirty" ]; then
  echo "build-gpu-playground-provider: tracked provider inputs in $gpu_dir are dirty:" >&2
  printf '%s\n' "$dirty" >&2
  exit 1
fi

for req in cui.lock.json cui.a.gz; do
  if [ ! -f "$cui_provider/$req" ]; then
    echo "build-gpu-playground-provider: missing dependency file $cui_provider/$req" >&2
    exit 1
  fi
done

paths_overlap() {
  local a="${1%/}" b="${2%/}"
  [ -z "$a" ] && a="/"
  [ -z "$b" ] && b="/"
  [ "$a" = "$b" ] || [ "$a" = "/" ] || [ "$b" = "/" ] || [[ "$a" == "$b"/* ]] || [[ "$b" == "$a"/* ]]
}

if [ -z "$work" ]; then
  run_work="$(mktemp -d "${TMPDIR:-/tmp}/gpu-provider-XXXXXX")"
else
  work_parent="$(realpath -m "$work")"
  for protected in "$titan_src" "$prefix" "$titan_bundle" "$cui_provider" "$gpu_dir" "$out"; do
    if paths_overlap "$work_parent" "$protected"; then
      echo "build-gpu-playground-provider: --work ($work_parent) overlaps protected path ($protected)" >&2
      exit 1
    fi
  done
  mkdir -p "$work_parent"
  run_work="$(mktemp -d "$work_parent/gpu-provider-run-XXXXXX")"
fi
trap 'rm -rf "$run_work"' EXIT

deps="$run_work/deps"
tree="$run_work/tree"
mkdir -p "$deps" "$tree/gpu" "$out"

# Authenticate and decompress the pinned validation cui.a dependency before
# passing it as PROVIDER_PATH (`--provider-path`) to `make playground-provider`.
node -e '
const fs = require("node:fs");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const [cuiDir, outArchive] = process.argv.slice(1);
const wrapper = JSON.parse(fs.readFileSync(`${cuiDir}/cui.lock.json`, "utf8"));
if (!wrapper?.lock || wrapper.lock.format !== "2" || wrapper.lock.name !== "cui.a" ||
    typeof wrapper.lock.abi_key !== "string" || !/^[0-9a-f]{64}$/.test(wrapper.lock.abi_key) ||
    typeof wrapper.lock.sdk_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(wrapper.lock.sdk_sha256)) {
  throw new Error("cui.lock.json does not describe an ABI 3 format-2 cui.a provider");
}
const raw = zlib.gunzipSync(fs.readFileSync(`${cuiDir}/cui.a.gz`));
if (raw.length !== wrapper.archive?.bytes) {
  throw new Error(`cui.a decoded size ${raw.length} != lock ${wrapper.archive?.bytes}`);
}
const digest = crypto.createHash("sha256").update(raw).digest("hex");
if (digest !== wrapper.lock.archive_sha256) {
  throw new Error(`cui.a digest ${digest} != lock ${wrapper.lock.archive_sha256}`);
}
fs.writeFileSync(outArchive, raw);
' -- "$cui_provider" "$deps/cui.a"

(cd "$gpu_dir/src/gpu" && tar -cf - .) | (cd "$tree/gpu" && tar -xf -)

roots="gpu gpu.math gpu.mesh gpu.batch gpu.cui"

unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 LUA_INIT LUA_INIT_5_5 \
  ROCKS_TREE TITAN_ROOT TITANC TITAN_PATH TITAN_PATH_0_6 TITAN_PATH_0_7 TITAN_TARGET
export PATH="$prefix/bin:$PATH"
export TITAN_BUILD_PROFILE=validation

make -C "$titan_src" -j"$(nproc)" \
  PREFIX="$prefix" ROCKS_TREE="$prefix" TITAN_BUILD_PROFILE=validation \
  PLAYGROUND_OUT="$titan_bundle" \
  TITAN_PLAYGROUND_BUILD_DIR="$run_work/build" \
  PROVIDER_OUT="$out" \
  PROVIDER_NAME=gpu.a \
  PROVIDER_TREE="$tree" \
  PROVIDER_PATH="$deps" \
  PROVIDER_ROOTS="$roots" \
  PROVIDER_C_SOURCES="" \
  playground-provider

for req in gpu.lock.json gpu_catalog.bin gpu.a.gz; do
  if [ ! -f "$out/$req" ]; then
    echo "build-gpu-playground-provider: missing expected output $out/$req" >&2
    exit 1
  fi
done
echo "[build-gpu-playground-provider] built gpu provider ($gpu_revision) in $out"
