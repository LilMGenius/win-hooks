#!/bin/sh
# Installs agenv from this release-candidate folder with only the tools every Linux has (sh,
# sha256sum, cp, mv): every file is checked against SHA256SUMS before anything is written, the
# binary is copied beside the target, checked again, and only then moved over the installed one, so
# a changed, truncated or missing file leaves an existing install exactly as it was.
#   sh install.sh [target directory, default ~/.local/bin]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
target=${1:-"$HOME/.local/bin"}
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64|Linux-amd64) t=linux-x64 ;;
  *) echo "agenv: this candidate has no binary for $(uname -s) $(uname -m); nothing was installed" >&2; exit 1 ;;
esac
cd "$here"
if ! sha256sum --check --strict --quiet SHA256SUMS >/dev/null 2>&1; then
  echo "agenv: the candidate does not match its SHA256SUMS; nothing was installed" >&2
  exit 5
fi
if ! grep -q "  $t/agenv\$" SHA256SUMS; then echo "agenv: SHA256SUMS names no $t binary; nothing was installed" >&2; exit 5; fi
mkdir -p "$target"
# agenv, then its PC window (agenv desktop finds it beside agenv) when the candidate holds one.
for name in agenv agenv-desktop; do
  want=$(grep "  $t/$name\$" SHA256SUMS | cut -d' ' -f1 || true)
  [ -n "$want" ] || continue
  tmp="$target/.$name.new.$$"
  cp "$t/$name" "$tmp"
  got=$(sha256sum "$tmp" | cut -d' ' -f1)
  if [ "$got" != "$want" ]; then rm -f "$tmp"; echo "agenv: the copy of $name does not match SHA256SUMS; it was not installed" >&2; exit 5; fi
  chmod 755 "$tmp"
  mv -f "$tmp" "$target/$name"
  echo "installed $target/$name $want"
done
