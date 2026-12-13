#!/bin/sh
set -eu

case "$(uname -s)" in
  Darwin|Linux) ;;
  *) echo 'Use scripts/install.ps1 on Windows.' >&2; exit 1 ;;
esac

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1 ||
   ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || major === 22 && minor >= 14 ? 0 : 1)'; then
  echo 'Install Node.js 22.14.0 or newer from nodejs.org, then run this script again.' >&2
  exit 1
fi

install_prefix="${GEMINI_CHAN_INSTALL_PREFIX:-$HOME/.local}"
package="${1:-./gemini-chan-companion-0.1.0.tgz}"
[ -f "$package" ] || { echo "Pass the downloaded release .tgz path, or run npm ci and npm pack first." >&2; exit 1; }
npm install --global --prefix "$install_prefix" -- "$package"
printf '\nTo enable the background service after pairing, stop setup with Ctrl+C and run:\n  "%s/bin/gemini-chan-companion" service install\n\n' "$install_prefix"
exec "$install_prefix/bin/gemini-chan-companion" setup
