#!/bin/bash
set -eu
cd "$(dirname "$0")"
runtime=./runtime/aidesk-runtime
desktop=./desktop/AIDesk.app/Contents/MacOS/AIDesk
export AIDESK_MANAGED_HOST=1

# 独立 Host 的生命周期归原启动方管理。
if "$runtime" host-info >/dev/null 2>&1; then
  exec "$desktop" "$@"
fi

work=$(mktemp -d)
cleanup() {
  exec 3>&-
  if [ -n "${host_pid:-}" ]; then wait "$host_pid" || true; fi
  rm -f "$work/input" "$work/ready"
  rmdir "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
mkfifo "$work/input"
"$runtime" host --managed <"$work/input" >"$work/ready" &
host_pid=$!
# 只有脚本保留写端。脚本退出或被强制结束时，Host 收到 EOF。
exec 3>"$work/input"
for ((i=0; i<300; i++)); do
  if grep -qx '@host-ready' "$work/ready" 2>/dev/null; then
    "$desktop" "$@" 3>&-
    exit $?
  fi
  kill -0 "$host_pid" 2>/dev/null || break
  sleep 0.1
done
echo 'AIDesk Host 未能启动，请检查 Runtime 日志。' >&2
exit 1
