#!/bin/bash
# Installed Apple XCTest and Chrome only. Synthetic, silent, loopback-only.
set -euo pipefail
: "${DEVELOPER_DIR:?}" "${PLAYWRIGHT_MODULE:?}" "${NOVA_HOST_CHROME:?}"
: "${NATIVE_SIM_RUNTIME:?}" "${NATIVE_SIM_TYPE:?}"
repo="$PWD"
run_dir=$(mktemp -d /tmp/canvas-delegated-native.XXXXXX)
fixture_pid='';sim_id=''
cleanup(){
 if [[ -n "$fixture_pid" ]]; then kill -TERM "$fixture_pid" 2>/dev/null || true; wait "$fixture_pid" 2>/dev/null || true; fi
 if [[ -n "$sim_id" ]]; then xcrun simctl shutdown "$sim_id" >/dev/null 2>&1 || true; fi
}
trap 'rc=$?; cleanup; exit "$rc"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -p "$run_dir/LocalConnector/host"
cp -R DisplayRelay "$run_dir/"
cp -R LocalConnector/private-media "$run_dir/LocalConnector/"
cp -R LocalConnector/host/extension "$run_dir/LocalConnector/host/"
cd "$run_dir"
CANVAS_NATIVE_READY="$run_dir/ready.json" node LocalConnector/private-media/delegated-e2e.mjs >fixture.log 2>&1 &
fixture_pid=$!
for ((attempt=0;attempt<100;attempt++)); do
 [[ -f ready.json ]] && break
 kill -0 "$fixture_pid" 2>/dev/null || { cat fixture.log; exit 1; }
 sleep 0.2
done
test -f ready.json
python3 LocalConnector/private-media/native/make-project.py project
python3 - <<'PY'
import pathlib,json
s=pathlib.Path('LocalConnector/private-media/native/DelegatedTests.swift').read_text()
pathlib.Path('project/NativeTests.swift').write_text(s.replace('FIXTURE_URL',json.load(open('ready.json'))['url']))
PY
sim_id=$(xcrun simctl create Canvas-Delegated-Control-Test "$NATIVE_SIM_TYPE" "$NATIVE_SIM_RUNTIME")
printf '%s\n' "$sim_id" >simulator-id.txt
printf 'Synthetic native evidence: %s\n' "$run_dir"
xcodebuild test -project project/Harness.xcodeproj -scheme NativeTests -destination "id=$sim_id" -parallel-testing-enabled NO -derivedDataPath build -resultBundlePath result.xcresult CODE_SIGNING_ALLOWED=NO >xcode.log 2>&1
xcrun xcresulttool get test-results summary --path result.xcresult >summary.json
python3 - <<'PY'
import json
r=json.load(open('summary.json'))
assert r.get('result')=='Passed' and r.get('passedTests',0)>=1 and r.get('failedTests')==0,r
PY
