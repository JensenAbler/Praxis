#!/usr/bin/env bash
# Rebuild the read-only dependency tree that a project's registered validation
# command links into its workspace: /opt/praxis/deps/<project>/node_modules.
#
# Those trees used to ship inside the container image (deploy/Containerfile.dependencies).
# Since jobs moved to native root they live on the host, and nothing recreates them
# if they go missing, so `npm test` in a fresh workspace fails on a dangling link.
#
# Usage (as root, e.g. through a Praxis job):
#   scripts/rebuild-host-deps.sh <projectId> <dir-with-package.json-and-package-lock.json> [--force]
#
# Typical source dir: a fresh managed workspace of that project at the current main.
# Skips the install when the existing tree was built from an identical lockfile,
# unless --force is given. Builds in a staging dir and swaps it in, so a failed
# install leaves the previous tree in place.
set -euo pipefail

project=${1:-}
source_dir=${2:-}
force=${3:-}

if [[ ! $project =~ ^[a-z0-9][a-z0-9_-]{0,63}$ ]] || [[ -z $source_dir ]]; then
  echo "usage: $0 <projectId> <source-dir> [--force]" >&2
  exit 2
fi
if [[ -n $force && $force != --force ]]; then
  echo "unknown option: $force" >&2
  exit 2
fi
for file in package.json package-lock.json; do
  if [[ ! -f $source_dir/$file ]]; then
    echo "missing $source_dir/$file (npm ci needs a lockfile)" >&2
    exit 2
  fi
done
if [[ $(id -u) -ne 0 ]]; then
  echo "run as root: /opt/praxis/deps is root-owned" >&2
  exit 2
fi

root=/opt/praxis/deps
target=$root/$project
staging=$root/.$project-staging
wanted=$(sha256sum "$source_dir/package-lock.json" | cut -d' ' -f1)

if [[ -z $force && -d $target/node_modules && -f $target/package-lock.json ]]; then
  have=$(sha256sum "$target/package-lock.json" | cut -d' ' -f1)
  if [[ $have == "$wanted" ]]; then
    echo "{\"project\":\"$project\",\"lockSha256\":\"$wanted\",\"rebuilt\":false}"
    exit 0
  fi
fi

mkdir -p "$root"
chmod -R u+w "$staging" 2>/dev/null || true
rm -rf "$staging"
mkdir -p "$staging"
cp "$source_dir/package.json" "$source_dir/package-lock.json" "$staging/"
(cd "$staging" && npm ci --no-audit --no-fund >&2)
test -d "$staging/node_modules"

if [[ -e $target ]]; then
  chmod -R u+w "$target"
  rm -rf "$target"
fi
mv "$staging" "$target"
# Readable by any job user (root's umask can leave it root-only), writable by none.
chmod -R a+rX,a-w "$target"
echo "{\"project\":\"$project\",\"lockSha256\":\"$wanted\",\"rebuilt\":true}"
