"""Exercise an installed CLI and real Chrome against a loopback canvas receiver.

No discovery, Cast socket, helper override, or physical screen is used. The
receiver acknowledges render only after its browser paints the requested text.
Run inside the fresh SSH environment created by headless-release-gate.sh.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


PAGE = b'''<!doctype html><style>body { background: black; color: white;
font: 80px sans-serif; } canvas { width: 400px; height: 200px; }</style>
<div id="board">Awaiting render</div><canvas id="motion"></canvas><script>
const canvasID = 'release-gate-canvas';
globalThis.__novaStreaming = {
  pairing: () => ({ canvasID, link: location.origin + '/agent#' + 'a'.repeat(32) }),
  snapshot: () => ({ canvasID, revision: 1 })
};
const audio = new AudioContext();
const tone = audio.createOscillator(); const volume = audio.createGain();
volume.gain.value = 0.02; tone.frequency.value = 880;
tone.connect(volume).connect(audio.destination); tone.start(); audio.resume();
const ctx = document.querySelector('canvas').getContext('2d');
function animate(t) {
 ctx.fillStyle = 'black'; ctx.fillRect(0,0,300,150);
 ctx.fillStyle = 'white'; ctx.fillRect((t/10)%250,50,50,50);
 requestAnimationFrame(animate);
} requestAnimationFrame(animate);
async function poll() {
 const state = await (await fetch('/fixture/state')).json();
 if (state.render && document.querySelector('#board').textContent !== state.render) {
  document.querySelector('#board').textContent = state.render;
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await fetch('/fixture/paint', {method:'POST', body:JSON.stringify({text:state.render})});
 }
 setTimeout(poll, 50);
} poll();
</script>'''


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', type=Path, required=True)
    parser.add_argument('--evidence', type=Path, required=True)
    args = parser.parse_args()
    assert not os.environ.get('DISPLAY') and not os.environ.get('WAYLAND_DISPLAY')
    assert not os.isatty(0), 'Smoke must run without a terminal/GUI'
    assert not os.environ.get('NOVA_HOST_HELPER') and not os.environ.get('NOVA_SINK')
    evidence = {'physicalTVContacted': False, 'commands': {}}
    state = {'render': None, 'paint': None}
    painted = threading.Event()

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, value, status=200):
            data = json.dumps(value).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path == '/appliance':
                self.send_response(200)
                self.send_header('Content-Type', 'text/html')
                self.send_header('Content-Length', str(len(PAGE)))
                self.end_headers()
                self.wfile.write(PAGE)
            elif self.path == '/fixture/state':
                self.reply(state)
            else:
                self.reply({'ok': False}, 404)

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))))
            if self.path == '/fixture/paint' and body.get('text') == state['render']:
                state['paint'] = body['text']
                painted.set()
                self.reply({'ok': True})
            elif self.path == '/control/claim_canvas' and body.get('code') == 'a' * 32:
                self.reply({'ok': True, 'result': {'controlToken': 'local-fixture-token'}})
            elif self.headers.get('Authorization') != 'Bearer local-fixture-token':
                self.reply({'ok': False}, 403)
            elif self.path == '/control/get_canvas':
                self.reply({'ok': True, 'result': {'canvasID': 'release-gate-canvas', 'revision': 1}})
            elif self.path == '/control/render' and body.get('slug') == 'clock':
                state['render'] = 'Canvas release gate: clock'
                if not painted.wait(10):
                    self.reply({'ok': False, 'error': 'fixture_paint_timeout'}, 500)
                else:
                    self.reply({'ok': True, 'result': {'receipt': 'paint', 'revision': 2}})
            else:
                self.reply({'ok': False}, 404)

    server = ThreadingHTTPServer(('127.0.0.1', 0), Receiver)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f'http://127.0.0.1:{server.server_port}'
    env = dict(os.environ, NOVA_ORIGIN=origin)
    session = 'releasegate'

    def command(name, body):
        proc = subprocess.run([str(args.binary), name], input=json.dumps(body),
                              text=True, capture_output=True, env=env, timeout=75)
        result = json.loads(proc.stdout)
        evidence['commands'][name] = {'exit': proc.returncode, 'result': result}
        assert proc.returncode == 0 and result.get('ok') is True, (name, result)
        return result

    stream = None
    failed = False
    try:
        start = command('host_start', {'sessionID': session,
                        'presentationURL': origin + '/appliance', 'mode': 'headless'})
        assert start['state'] in ('capturing', 'streaming')
        # Local host_start deliberately returns before binding. host_status uses
        # the ordinary seat reconciliation/claim path; do not seed state.json.
        ready = command('host_status', {'sessionID': session})
        screen = ready['binding']['screenID']
        assert screen.startswith('stream-')
        stream = subprocess.Popen([str(args.binary), 'host_stream'], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        stream.stdin.write(json.dumps({'sessionID': session}).encode())
        stream.stdin.close()
        media = bytearray()
        def drain():
            while chunk := stream.stdout.read(4096):
                media.extend(chunk)
        threading.Thread(target=drain, daemon=True).start()
        canvas = command('get_canvas', {'screenID': screen})
        render = command('render', {'screenID': screen, 'slug': 'clock', 'params': {},
                         'operationID': 'release-gate-clock',
                         'expectedRevision': canvas['result']['revision']})
        assert render['result']['receipt'] == 'paint' and painted.is_set()
        first = command('host_status', {'sessionID': session})
        time.sleep(3)
        last = command('host_status', {'sessionID': session})
        evidence['captureBefore'] = first
        evidence['captureAfter'] = last
        for key in ('videoCaptured', 'audioCaptured'):
            assert last[key] > first[key] > 0, (key, first, last)
        assert media[:4] == bytes.fromhex('1a45dfa3') and len(media) > 4096
        evidence['webmBytes'] = len(media)
        evidence['paint'] = state['paint']
    except BaseException as error:
        failed = True
        evidence['error'] = str(error)
        raise
    finally:
        try:
            stopped = command('host_stop', {'sessionID': session})
            assert stopped['state'] == 'stopped'
            # Failed startup retains its diagnostic snapshot after stop. On a
            # successful render, require the ordinary stopped status as well.
            if not failed:
                final = command('host_status', {'sessionID': session})
                assert final['state'] == 'stopped'
            if stream:
                stream.wait(timeout=10)
                assert stream.returncode == 0, stream.stderr.read().decode()
            evidence['passed'] = not failed
        except BaseException as error:
            evidence['cleanupError'] = str(error)
            evidence['passed'] = False
            if not failed:
                raise
        finally:
            server.shutdown()
            args.evidence.write_text(json.dumps(evidence, indent=2) + '\n')


if __name__ == '__main__':
    main()
