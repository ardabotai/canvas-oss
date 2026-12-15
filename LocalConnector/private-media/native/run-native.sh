#!/bin/bash
# Run from repository root on the Mac. Uses installed dependencies only.
set -euo pipefail
: "${DEVELOPER_DIR:?Select an already installed Xcode for this process}"
: "${PLAYWRIGHT_MODULE:?Absolute path to an existing Playwright index.mjs}"
: "${NOVA_HOST_CHROME:?Absolute path to existing Chrome executable}"
: "${NATIVE_TEST_CLIP:?Path to an unprotected synthetic WebM clip}"
: "${NATIVE_SIM_RUNTIME:?Installed simctl runtime identifier}"
: "${NATIVE_SIM_TYPE:?Installed simctl device type identifier}"
repo="$PWD"
run_dir=$(mktemp -d /tmp/canvas-private-native-run.XXXXXX)
fixture_pid=''
sim_id=''
cleanup() {
 if [[ -n "$fixture_pid" ]]; then kill -TERM "$fixture_pid" 2>/dev/null || true; wait "$fixture_pid" 2>/dev/null || true; fi
 if [[ -n "$sim_id" ]]; then xcrun simctl shutdown "$sim_id" >/dev/null 2>&1 || true; fi
}
trap 'native_exit_code=$?; cleanup; exit "$native_exit_code"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -p "$run_dir/LocalConnector"
cp -R "$repo/LocalConnector/private-media" "$run_dir/LocalConnector/"
mkdir -p "$run_dir/LocalConnector/host"
cp -R "$repo/LocalConnector/host/extension" "$run_dir/LocalConnector/host/"
cp "$NATIVE_TEST_CLIP" "$run_dir/native-clip.webm"
# Instrument only the disposable copy, never the production/private owner page.
python3 - "$run_dir/LocalConnector/private-media/ui.mjs" <<'PYINSTRUMENT'
import pathlib,sys
p=pathlib.Path(sys.argv[1]);s=p.read_text()
s='import { nativePerformanceScript } from "./native/performance.mjs";\n'+s
s=s.replace('</script>`;', '</script><script>${nativePerformanceScript}</script>`;',1)
p.write_text(s)
PYINSTRUMENT
cd "$run_dir"
node LocalConnector/private-media/native/fixture.mjs >fixture.log 2>&1 &
fixture_pid=$!
for ((attempt=0;attempt<100;attempt++)); do
 [[ -f native-ready.json ]] && break
 kill -0 "$fixture_pid" 2>/dev/null || { cat fixture.log; exit 1; }
 sleep 0.2
done
[[ -f native-ready.json ]] || { echo 'Fixture readiness timeout'; exit 1; }
python3 LocalConnector/private-media/native/make-project.py project
python3 - <<'PY'
import json,pathlib
m=json.load(open('native-ready.json'))
s=pathlib.Path('LocalConnector/private-media/native/NativeTests.swift').read_text()
pathlib.Path('project/NativeTests.swift').write_text(s.replace('FIXTURE_URL',m['url']).replace('DIAGNOSTICS_URL',m['diagnostics']))
PY
sim_id=$(xcrun simctl create Canvas-Private-Control-Test "$NATIVE_SIM_TYPE" "$NATIVE_SIM_RUNTIME")
printf '%s\n' "$sim_id" >simulator-id.txt
printf 'Synthetic test evidence: %s\n' "$run_dir"
xcodebuild test -project project/Harness.xcodeproj -scheme NativeTests \
 -destination "id=$sim_id" -parallel-testing-enabled NO \
 -derivedDataPath build -resultBundlePath result.xcresult CODE_SIGNING_ALLOWED=NO \
 >xcode.log 2>&1
# The trap shuts down only our newly created device; keeps evidence/device for inspection.

# xcodebuild can exit zero after a runner restart despite a failed test. Trust the bundle.
xcrun xcresulttool get test-results summary --path result.xcresult > summary.json
python3 - <<'PYRESULT'
import json
r=json.load(open('summary.json'))
assert r.get('result') == 'Passed' and r.get('passedTests',0) >= 1 and r.get('failedTests') == 0, r
PYRESULT
