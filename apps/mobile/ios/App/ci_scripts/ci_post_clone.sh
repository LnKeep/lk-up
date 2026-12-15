#!/bin/sh
# Xcode Cloud post-clone hook for LineKeeper Up.
#
# Xcode Cloud builds the workspace apps/mobile/ios/App/App.xcworkspace, scheme `App`, and runs the
# scripts in this folder (it must sit next to the workspace). The runner starts with a bare
# checkout and no JavaScript toolchain, so before xcodebuild can archive we have to:
#   1. install Bun (workspace package manager) and Node 24 (the Capacitor CLI runs on Node);
#   2. install the workspace and build the web bundle (apps/web/dist);
#   3. let Capacitor copy the bundle into ios/App/App/public and refresh the plugin list;
#   4. install the CocoaPods dependencies the workspace references.
#
# Build numbers: CURRENT_PROJECT_VERSION stays 1 in the project on purpose. Xcode Cloud's archive
# action overrides CFBundleVersion with its own, always increasing build counter, exactly as the
# LineKeeper phone app does; MARKETING_VERSION (CFBundleShortVersionString) is the SemVer we ship.
set -e

BUN_VERSION=1.3.12   # same as the developer machines and CI (root package.json "engines")
NODE_MAJOR=24

# Cloud runners occasionally drop connections mid-download, so every network-heavy step gets
# three attempts before the build fails (the LineKeeper app's hook learned this the hard way).
retry() {
  n=1
  until "$@"; do
    if [ "$n" -ge 3 ]; then
      echo "retry: '$*' failed $n times - giving up" >&2
      return 1
    fi
    n=$((n + 1))
    echo "retry: '$*' failed - attempt $n of 3 in 10s" >&2
    sleep 10
  done
}

# --- Bun: the official installer, pinned to the version the lockfile was written with -------------
install_bun() {
  curl -fsSL https://bun.sh/install | bash -s "bun-v${BUN_VERSION}"
}
retry install_bun
export BUN_INSTALL="$HOME/.bun"
export PATH="$BUN_INSTALL/bin:$PATH"
bun --version

# --- Node 24: the official tarball (no Homebrew round trip; `brew install node@24` also works) ----
install_node() {
  case "$(uname -m)" in
    arm64) node_arch=arm64 ;;
    x86_64) node_arch=x64 ;;
    *) echo "install_node: unsupported architecture $(uname -m)" >&2; return 1 ;;
  esac
  node_dist="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  node_tarball=$(curl -fsSL "$node_dist/SHASUMS256.txt" | awk '{ print $2 }' | grep "darwin-${node_arch}.tar.gz\$" | head -n 1)
  if [ -z "$node_tarball" ]; then
    echo "install_node: no darwin-${node_arch} tarball listed at $node_dist" >&2
    return 1
  fi
  rm -rf "$HOME/node"
  mkdir -p "$HOME/node"
  curl -fsSL "$node_dist/$node_tarball" | tar -xz -C "$HOME/node" --strip-components=1
}
retry install_node
export PATH="$HOME/node/bin:$PATH"
node --version

# --- Workspace install, web build, Capacitor sync, pods -------------------------------------------
cd "$CI_PRIMARY_REPOSITORY_PATH"
retry bun install --frozen-lockfile
bun run build:web

cd apps/mobile
bunx cap sync ios

# A missing web bundle does not fail the archive (public/ is a folder reference), but Capacitor
# then aborts at launch with "Unable to find application directory". Fail here instead.
if [ ! -f ios/App/App/public/index.html ]; then
  echo "ci_post_clone: ios/App/App/public/index.html is missing after cap sync" >&2
  echo "ci_post_clone: apps/web/dist contains: $(ls ../web/dist 2>/dev/null | tr '\n' ' ')" >&2
  exit 1
fi
echo "ci_post_clone: web bundle in place ($(find ios/App/App/public -type f | wc -l | tr -d ' ') files)"

cd ios/App
export LANG=en_US.UTF-8
retry pod install
