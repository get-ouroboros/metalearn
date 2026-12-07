#!/bin/sh
# metalearn installer: https://get-ouroboros.github.io/metalearn/
#   curl -fsSL https://get-ouroboros.github.io/metalearn/install.sh | sh
# Env: METALEARN_VERSION (e.g. 0.1.0), METALEARN_INSTALL_DIR (default ~/.local/bin)
set -eu

REPO="get-ouroboros/metalearn"
DOCS="https://get-ouroboros.github.io/metalearn"

say() { printf '%s\n' "$*"; }
err() { printf 'error: %s\n' "$*" >&2; }
die() { err "$*"; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required but was not found"; }

main() {
  [ "$(uname -s)" = "Darwin" ] || unsupported
  arch="$(uname -m)"
  if [ "$arch" = "x86_64" ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then
    arch="arm64" # shell is running under Rosetta on an Apple Silicon Mac
  fi
  [ "$arch" = "arm64" ] || unsupported

  need curl
  need tar
  need shasum

  if [ -n "${METALEARN_VERSION:-}" ]; then
    tag="v${METALEARN_VERSION#v}"
  else
    say "Looking up the latest release..."
    url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest")" ||
      die "could not resolve the latest release"
    case "$url" in
      */tag/*) tag="${url##*/tag/}" ;;
      *) die "could not resolve the latest release (no releases published yet?)" ;;
    esac
  fi
  case "$tag" in
    v[0-9]*) ;;
    *) die "invalid version: $tag" ;;
  esac
  case "$tag" in
    *[!A-Za-z0-9._-]*) die "invalid version: $tag" ;;
  esac

  asset="metalearn-$tag-darwin-arm64.tar.gz"
  base="https://github.com/$REPO/releases/download/$tag"
  install_dir="${METALEARN_INSTALL_DIR:-$HOME/.local/bin}"
  while [ "$install_dir" != "/" ] && [ "${install_dir%/}" != "$install_dir" ]; do
    install_dir="${install_dir%/}"
  done

  tmp="$(mktemp -d "${TMPDIR:-/tmp}/metalearn-install.XXXXXX")"
  staged=""
  trap 'rm -rf "$tmp" ${staged:+"$staged"}' EXIT
  trap 'exit 130' INT HUP TERM

  say "Downloading metalearn $tag (darwin-arm64)..."
  progress="-sS"
  [ -t 2 ] && progress="--progress-bar"
  curl -fL $progress -o "$tmp/$asset" "$base/$asset" ||
    die "download failed: $base/$asset (does release $tag exist? see https://github.com/$REPO/releases)"

  # Only a 404 means "no checksum published" (older releases); any other failure stops the install.
  http_code="$(curl -sSL -o "$tmp/$asset.sha256" -w '%{http_code}' "$base/$asset.sha256")" ||
    die "could not fetch the checksum for $asset"
  case "$http_code" in
    200)
      expected="$(awk 'NR==1 {print $1}' "$tmp/$asset.sha256")"
      actual="$(shasum -a 256 "$tmp/$asset" | awk '{print $1}')"
      [ -n "$expected" ] && [ "$expected" = "$actual" ] ||
        die "checksum mismatch for $asset (expected $expected, got $actual)"
      say "Checksum verified."
      ;;
    404) say "Note: no checksum published for $tag; skipping verification." ;;
    *) die "could not fetch the checksum for $asset (HTTP $http_code)" ;;
  esac

  mkdir -p "$install_dir"
  dest="$install_dir/metalearn"
  staged="$install_dir/.metalearn.$$"
  tar -xzOf "$tmp/$asset" metalearn > "$staged" || die "could not extract $asset"
  chmod 755 "$staged"
  xattr -d com.apple.quarantine "$staged" >/dev/null 2>&1 || true
  mv -f "$staged" "$dest"
  staged=""

  say ""
  say "Installed $("$dest" --version 2>/dev/null || echo "metalearn $tag") to $dest"

  case ":$PATH:" in
    *":$install_dir:"*) ;;
    *)
      case "${SHELL:-}" in
        */zsh) profile="~/.zshrc" ;;
        */bash) profile="~/.bash_profile" ;;
        *) profile="your shell profile" ;;
      esac
      say ""
      say "$install_dir is not on your PATH. Add it to $profile:"
      say ""
      say "  export PATH=\"$install_dir:\$PATH\""
      ;;
  esac

  say ""
  say "Next steps"
  say "  1. Sign in to Claude Code (or set ANTHROPIC_API_KEY)."
  say "  2. Run: metalearn --open"
  say "  3. It opens a local page where you create a workspace."
  say ""
  say "Docs: $DOCS/guide/getting-started"
}

unsupported() {
  err "metalearn binaries are only published for macOS on Apple Silicon (darwin-arm64)."
  err "To build from source, see $DOCS/guide/getting-started#build-from-source"
  exit 1
}

main "$@"
