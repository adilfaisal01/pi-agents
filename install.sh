#!/usr/bin/env bash
# Install the CLI on PATH, keep the API key where the systemd unit can read it,
# and enable the daily timer. Run with --help for options.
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

usage() {
	cat <<'EOF'
Install the CLI on PATH, keep the API key where the systemd unit can read it,
and enable the daily timer.

  ./install.sh              install + enable the timer
  ./install.sh --no-timer   install only (run it by hand or from cron)
  ./install.sh --force      overwrite an existing env file
EOF
}

timer=1
force=0
for arg in "$@"; do
	case $arg in
	--no-timer) timer=0 ;;
	--force) force=1 ;;
	-h | --help)
		usage
		exit 0
		;;
	*)
		echo "unknown argument: $arg" >&2
		usage >&2
		exit 2
		;;
	esac
done

bin_dir=${BIN_DIR:-$HOME/.local/bin}
config_dir=${XDG_CONFIG_HOME:-$HOME/.config}/ollama-cloud-sync
env_file=$config_dir/env

mkdir -p "$bin_dir" "$config_dir"

ln -sfn "$repo/bin/ollama-cloud-sync" "$bin_dir/ollama-cloud-sync"
echo "linked  $bin_dir/ollama-cloud-sync -> $repo/bin/ollama-cloud-sync"

# Either variable is accepted; write the tool's own name so the unit reads one.
key_name=""
key_value=""
if [ -n "${OLLAMA_CLOUD_SYNC_API_KEY:-}" ]; then
	key_name=OLLAMA_CLOUD_SYNC_API_KEY
	key_value=$OLLAMA_CLOUD_SYNC_API_KEY
elif [ -n "${OLLAMA_API_OPENCODE_KEY:-}" ]; then
	key_name=OLLAMA_API_OPENCODE_KEY
	key_value=$OLLAMA_API_OPENCODE_KEY
fi

if [ -s "$env_file" ] && [ "$force" -eq 0 ]; then
	echo "keep    $env_file (use --force to rewrite it)"
elif [ -n "$key_value" ]; then
	umask 077
	printf '%s=%s\n' "$key_name" "$key_value" >"$env_file"
	chmod 600 "$env_file"
	echo "wrote   $env_file (0600)"
else
	echo "warn    neither OLLAMA_CLOUD_SYNC_API_KEY nor OLLAMA_API_OPENCODE_KEY is set;" >&2
	echo "        write the key to $env_file yourself" >&2
fi

echo
echo "dry run (with the shell's key removed, i.e. exactly what the unit will see):"
if ! env -u OLLAMA_CLOUD_SYNC_API_KEY -u OLLAMA_API_OPENCODE_KEY \
	"$bin_dir/ollama-cloud-sync" sync --dry-run --quiet; then
	echo "dry run failed: fix the key in $env_file before enabling the timer" >&2
	exit 1
fi

if [ "$timer" -eq 0 ]; then
	echo
	echo "timer   not installed (--no-timer). The command is on PATH:"
	echo "        ollama-cloud-sync sync"
	exit 0
fi

unit_dir=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
mkdir -p "$unit_dir"
# The unit must run the binary this install linked (BIN_DIR=...) and read the
# key from the file this script wrote (XDG_CONFIG_HOME=...), so both paths are
# substituted rather than trusted to the template's defaults.
escape() { printf '%s' "$1" | sed -e 's/[&|\\]/\\&/g'; }
escaped_bin=$(escape "$bin_dir/ollama-cloud-sync")
escaped_env=$(escape "$env_file")
# EnvironmentFile takes a bare path (quotes become part of it and systemd then
# ignores the file); the tool also reads that path itself as a fallback.
sed -e "s|%h/.local/bin/ollama-cloud-sync|\"$escaped_bin\"|" \
	-e "s|EnvironmentFile=-%h/.config/ollama-cloud-sync/env|EnvironmentFile=-$escaped_env|" \
	"$repo/systemd/ollama-cloud-sync.service" >"$unit_dir/ollama-cloud-sync.service"
chmod 644 "$unit_dir/ollama-cloud-sync.service"
# The unit must resolve the same config/state paths this install just used, so
# any XDG override in this shell is baked in (systemd user units do not inherit it).
# Written quoted, via a file, so a path with spaces or backslashes survives.
env_lines=$(mktemp)
if [ -n "${XDG_CONFIG_HOME:-}" ]; then
	printf 'Environment="XDG_CONFIG_HOME=%s"\n' "$XDG_CONFIG_HOME" >>"$env_lines"
fi
if [ -n "${XDG_STATE_HOME:-}" ]; then
	printf 'Environment="XDG_STATE_HOME=%s"\n' "$XDG_STATE_HOME" >>"$env_lines"
fi
if [ -s "$env_lines" ]; then
	sed -i "/^\[Service\]/r $env_lines" "$unit_dir/ollama-cloud-sync.service"
fi
rm -f "$env_lines"
install -m 644 "$repo/systemd/ollama-cloud-sync.timer" "$unit_dir/"
# Catch a unit the generator rejects before it fails silently in the journal.
# No pipeline here: `grep -q` closing early plus `set -o pipefail` would invert it.
if command -v systemd-analyze >/dev/null 2>&1; then
	verify_out=$(systemd-analyze verify --user "$unit_dir/ollama-cloud-sync.service" 2>&1 || true)
	case $verify_out in
	*ollama-cloud-sync*)
		printf '%s\n' "$verify_out" >&2
		echo "the generated unit does not verify; not enabling the timer" >&2
		exit 1
		;;
	esac
fi

systemctl --user daemon-reload
systemctl --user enable --now ollama-cloud-sync.timer

echo
systemctl --user list-timers ollama-cloud-sync.timer --no-pager || true
echo
echo "logs: journalctl --user -u ollama-cloud-sync.service -n 40"
