#!/usr/bin/env bash
# toolchain.sh <dir>: the pinned toolchain for the driver's no-container mode (OD-2, --runner local).
# Same versions as study/containers/Dockerfile: Node 24.24.0 and 22.24.0 (official tarballs), uv 0.13.14,
# and Python 3.10-3.13 as fixed by that uv release. Every download is SHA-256 checked. Idempotent:
# re-running verifies and skips what is present. Writes <dir>/toolchain.json (record it in Addendum B).
# Supported hosts: macOS arm64 (the owner's Mac) and Linux x86_64.
set -euo pipefail
DIR="${1:?usage: toolchain.sh <dir>}"
mkdir -p "$DIR/cache"
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)
    NODE_OS=darwin-arm64; UV_TRIPLE=aarch64-apple-darwin
    NODE24_SHA=b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960
    NODE22_SHA=f9ae3f7a1f6b2824904a30a5c9bb0b9cd9ef0d8fbc1f1c9545adaa5bc8f071b8
    UV_SHA=698daab0890891db80485b6f400c1952b322c651f0a2a0213ce933da91e6a368 ;;
  Linux-x86_64)
    NODE_OS=linux-x64; UV_TRIPLE=x86_64-unknown-linux-gnu
    NODE24_SHA=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
    NODE22_SHA=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
    UV_SHA=7102a7a85acbd33cd847451ead0b1e955ce28029e17ddb6bcc2bbc35f8fa2595 ;;
  *) echo "toolchain.sh: unsupported host $(uname -s)-$(uname -m)" >&2; exit 2 ;;
esac
UV_VERSION=0.13.14
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
fetch() {  # url sha dest
  if [ -f "$3" ] && [ "$(sha256 "$3")" = "$2" ]; then return 0; fi
  curl -fsSLo "$3.part" "$1"
  [ "$(sha256 "$3.part")" = "$2" ] || { echo "toolchain.sh: checksum mismatch for $1" >&2; rm -f "$3.part"; exit 3; }
  mv "$3.part" "$3"
}
for pair in "24:v24.24.0:$NODE24_SHA" "22:v22.24.0:$NODE22_SHA"; do
  IFS=: read -r major ver sha <<< "$pair"
  tgz="$DIR/cache/node-$ver-$NODE_OS.tar.xz"
  fetch "https://nodejs.org/dist/$ver/node-$ver-$NODE_OS.tar.xz" "$sha" "$tgz"
  if [ "$("$DIR/node$major/bin/node" --version 2>/dev/null || true)" != "$ver" ]; then
    rm -rf "$DIR/node$major" && mkdir -p "$DIR/node$major"
    tar -xJf "$tgz" -C "$DIR/node$major" --strip-components=1
  fi
done
uvt="$DIR/cache/uv-$UV_TRIPLE.tar.gz"
fetch "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-$UV_TRIPLE.tar.gz" "$UV_SHA" "$uvt"
mkdir -p "$DIR/uv" && tar -xzf "$uvt" -C "$DIR/uv" --strip-components=1
# UV_PYTHON_BIN_DIR keeps uv from linking python3.X into the host user's ~/.local/bin.
UV_PYTHON_INSTALL_DIR="$DIR/python" UV_PYTHON_BIN_DIR="$DIR/bin" UV_CACHE_DIR="$DIR/cache/uv" "$DIR/uv/uv" python install 3.10 3.11 3.12 3.13
{
  printf '{\n  "host": "%s",\n  "node24": "%s",\n  "node22": "%s",\n  "uv": "%s",\n  "pythons": [\n' \
    "$(uname -s)-$(uname -m)" "$("$DIR/node24/bin/node" --version)" "$("$DIR/node22/bin/node" --version)" \
    "$("$DIR/uv/uv" --version | cut -d' ' -f2)"
  UV_PYTHON_INSTALL_DIR="$DIR/python" UV_PYTHON_BIN_DIR="$DIR/bin" "$DIR/uv/uv" python list --only-installed --python-preference only-managed --output-format json \
    | python3 -c 'import json,os,sys; d=os.path.realpath(sys.argv[1]); print(",\n".join("    " + json.dumps(p["version"]) for p in json.load(sys.stdin) if os.path.realpath(p["path"] or "").startswith(d + os.sep)))' "$DIR/python"
  printf '  ]\n}\n'
} > "$DIR/toolchain.json"
cat "$DIR/toolchain.json"
