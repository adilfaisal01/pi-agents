#!/usr/bin/env bash
# Local gate: unit tests, lint, and (when available) a systemd unit sanity check.
set -euo pipefail

self=$0
while [ -L "$self" ]; do
	target=$(readlink "$self")
	case $target in
	/*) self=$target ;;
	*) self=$(dirname "$self")/$target ;;
	esac
done
repo=$(CDPATH= cd -- "$(dirname "$self")" && pwd)
cd "$repo"

fail=0
step() { printf '\n== %s\n' "$*"; }

step "import"
python3 - <<'PY'
import sys
sys.path.insert(0, "src")
import ollama_cloud_sync as pkg
print("ollama-cloud-sync", pkg.__version__)
PY

step "tests"
python3 -m pytest -q || fail=1

step "lint"
if command -v ruff >/dev/null 2>&1; then
	ruff check . || fail=1
	ruff format --check . || fail=1
else
	echo "ruff not installed, skipping"
fi

step "systemd units"
if command -v systemd-analyze >/dev/null 2>&1; then
	# %h is not expanded by systemd-analyze --user, so verify a copy that is.
	tmp=$(mktemp -d)
	sed "s|%h|$HOME|g" systemd/ollama-cloud-sync.service >"$tmp/ollama-cloud-sync.service"
	sed "s|%h|$HOME|g" systemd/ollama-cloud-sync.timer >"$tmp/ollama-cloud-sync.timer"
	# Unrelated units on this box emit their own noise; only our files can fail us.
	out=$(systemd-analyze verify --user "$tmp/ollama-cloud-sync.timer" 2>&1 || true)
	if printf '%s\n' "$out" | grep -q 'ollama-cloud-sync'; then
		printf '%s\n' "$out" | grep 'ollama-cloud-sync'
		fail=1
	fi
	rm -rf "$tmp"
else
	echo "systemd-analyze not installed, skipping"
fi

step "shell scripts"
if command -v shellcheck >/dev/null 2>&1; then
	shellcheck install.sh check.sh bin/ollama-cloud-sync || fail=1
else
	echo "shellcheck not installed, skipping"
fi

step "result"
if [ "$fail" -ne 0 ]; then
	echo "FAILED"
	exit 1
fi
echo "ok"
