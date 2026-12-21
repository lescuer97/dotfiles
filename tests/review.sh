#!/bin/sh
# Use a private server and stub panes. Never touch the user's live tmux sessions.
set -eu
launcher="$(pwd)/codex/.local/bin/review"
fixture=$(mktemp -d /tmp/wp-review.XXXXXX)
cd "$fixture"
export HOME="$fixture" CODEX_THREAD_ID=test-thread
socket="$fixture/tmux.sock"
server() { tmux -S "$socket" "$@"; }
trap 'server kill-server 2>/dev/null || true; rm -rf "$fixture"' EXIT
git init -q "example repo"
cd "example repo"
export PATH="$fixture:$PATH"
for app in nvim lazygit; do
    printf '#!/bin/sh\nexec sleep 90\n' > "$fixture/$app"
    chmod +x "$fixture/$app"
done
export TMUX_PANE="$(server -f /dev/null new-session -dP -F '#{pane_id}' 'sleep 90')"
export TMUX="$socket,0,0"
pids=""
for i in 1 2 3 4 5; do
    "$launcher" &
    pids="$pids $!"
done
for pid in $pids; do wait "$pid"; done
[ "$(server list-windows | wc -l)" -eq 2 ]
[ "$(server list-panes | wc -l)" -eq 2 ]
editor=$(server display-message -p '#{pane_id}:#{pane_pid}')
server rename-window another-name
mkdir subdir
cd subdir
"$launcher"
[ "$editor" = "$(server display-message -p '#{pane_id}:#{pane_pid}')" ]
server kill-pane -t '{right}'
"$launcher"
[ "$(server list-panes | wc -l)" -eq 2 ]
[ "$editor" = "$(server display-message -p '#{pane_id}:#{pane_pid}')" ]
if CODEX_THREAD_ID=other "$launcher" 2>/dev/null; then exit 1; fi
[ "$(server list-windows | wc -l)" -eq 2 ]
echo "review reuse and repair passed"
