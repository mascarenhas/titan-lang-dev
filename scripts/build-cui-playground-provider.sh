#!/usr/bin/env bash
# Builds the validation-profile `titan-cui` playground provider (`cui.a.gz`,
# `cui_catalog.bin`, `cui.lock.json`) from a clean, pinned `titan-cui` checkout
# against a built Titan `playground-sdk` validation bundle.
#
# Usage:
#   scripts/build-cui-playground-provider.sh \
#     --titan-src <titan-checkout> \
#     --prefix <validation-prefix> \
#     --titan-bundle <PLAYGROUND_OUT> \
#     --cui-dir <titan-cui-checkout> \
#     --cui-revision <40-hex-sha> \
#     --out <PROVIDER_OUT> \
#     [--work <scratch-dir>]
set -euo pipefail

titan_src=""
prefix=""
titan_bundle=""
cui_dir="${TITAN_CUI_DIR:-}"
cui_revision=""
out=""
work=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --titan-src) titan_src="$2"; shift 2 ;;
    --prefix) prefix="$2"; shift 2 ;;
    --titan-bundle) titan_bundle="$2"; shift 2 ;;
    --cui-dir) cui_dir="$2"; shift 2 ;;
    --cui-revision) cui_revision="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --work) work="$2"; shift 2 ;;
    *) echo "build-cui-playground-provider: unknown option $1" >&2; exit 2 ;;
  esac
done

for pair in \
  "titan-src:$titan_src" \
  "prefix:$prefix" \
  "titan-bundle:$titan_bundle" \
  "cui-dir:$cui_dir" \
  "cui-revision:$cui_revision" \
  "out:$out"; do
  name="${pair%%:*}"
  val="${pair#*:}"
  if [ -z "$val" ]; then
    echo "build-cui-playground-provider: missing --$name" >&2
    exit 2
  fi
done

if ! [[ "$cui_revision" =~ ^[0-9a-f]{40}$ ]]; then
  echo "build-cui-playground-provider: --cui-revision must be a 40-hex lowercase commit SHA, got '$cui_revision'" >&2
  exit 1
fi

titan_src="$(realpath "$titan_src")"
prefix="$(realpath "$prefix")"
titan_bundle="$(realpath "$titan_bundle")"
cui_dir="$(realpath "$cui_dir")"
out="$(realpath -m "$out")"

head_sha="$(git -C "$cui_dir" rev-parse HEAD 2>/dev/null || true)"
if [ "$head_sha" != "$cui_revision" ]; then
  echo "build-cui-playground-provider: $cui_dir HEAD is '$head_sha', expected '$cui_revision'" >&2
  exit 1
fi

dirty="$(git -C "$cui_dir" status --porcelain -- \
  src/cui vendor/cui gen/browser scripts/cui_sources.lua ':(glob)LICENSE*' THIRD_PARTY_NOTICES.md)"
if [ -n "$dirty" ]; then
  echo "build-cui-playground-provider: tracked provider inputs in $cui_dir are dirty:" >&2
  printf '%s\n' "$dirty" >&2
  exit 1
fi

paths_overlap() {
  local a="${1%/}" b="${2%/}"
  [ -z "$a" ] && a="/"
  [ -z "$b" ] && b="/"
  [ "$a" = "$b" ] || [ "$a" = "/" ] || [ "$b" = "/" ] || [[ "$a" == "$b"/* ]] || [[ "$b" == "$a"/* ]]
}

if [ -z "$work" ]; then
  run_work="$(mktemp -d "${TMPDIR:-/tmp}/cui-provider-XXXXXX")"
else
  work_parent="$(realpath -m "$work")"
  for protected in "$titan_src" "$prefix" "$titan_bundle" "$cui_dir" "$out"; do
    if paths_overlap "$work_parent" "$protected"; then
      echo "build-cui-playground-provider: --work ($work_parent) overlaps protected path ($protected)" >&2
      exit 1
    fi
  done
  mkdir -p "$work_parent"
  run_work="$(mktemp -d "$work_parent/cui-provider-run-XXXXXX")"
fi
trap 'rm -rf "$run_work"' EXIT

tree="$run_work/tree"
mkdir -p "$tree/cui" "$out"
(cd "$cui_dir/src/cui" && tar -cf - .) | (cd "$tree/cui" && tar -xf -)
cp "$cui_dir"/vendor/cui/include/cui/*.h "$tree/cui/"
(cd "$cui_dir/vendor/cui" && tar -cf - src third_party) | (cd "$tree" && tar -xf -)

csources="$(CUI_SOURCES="$cui_dir/scripts/cui_sources.lua" "$prefix/bin/lua" -e '
local s = dofile(os.getenv("CUI_SOURCES"))
local t = {}
for _, list in ipairs({ s.core, s.fonts }) do
  for _, file in ipairs(list) do t[#t + 1] = file end
end
print(table.concat(t, " "))
')"

roots="$(CUI_SOURCES="$cui_dir/scripts/cui_sources.lua" "$prefix/bin/lua" -e '
print(table.concat(dofile(os.getenv("CUI_SOURCES")).browser_roots, " "))
')"

unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 LUA_INIT LUA_INIT_5_5 \
  ROCKS_TREE TITAN_ROOT TITANC TITAN_PATH TITAN_PATH_0_6 TITAN_PATH_0_7 TITAN_TARGET
export PATH="$prefix/bin:$PATH"
export TITAN_BUILD_PROFILE=validation

make -C "$titan_src" -j"$(nproc)" \
  PREFIX="$prefix" ROCKS_TREE="$prefix" TITAN_BUILD_PROFILE=validation \
  PLAYGROUND_OUT="$titan_bundle" \
  TITAN_PLAYGROUND_BUILD_DIR="$run_work/build" \
  PROVIDER_OUT="$out" \
  PROVIDER_NAME=cui.a \
  PROVIDER_TREE="$tree" \
  PROVIDER_ROOTS="$roots" \
  PROVIDER_C_SOURCES="$csources" \
  playground-provider

for req in cui.lock.json cui_catalog.bin cui.a.gz; do
  if [ ! -f "$out/$req" ]; then
    echo "build-cui-playground-provider: missing expected output $out/$req" >&2
    exit 1
  fi
done
echo "[build-cui-playground-provider] built cui provider ($cui_revision) in $out"
