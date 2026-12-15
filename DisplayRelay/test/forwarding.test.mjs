import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { forwardMedia } from "../forwarding.mjs";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function streams(accept = true) {
  const upload = Object.assign(new EventEmitter(), {
    paused: false,
    destroyed: false,
    pause() {
      this.paused = true;
    },
    resume() {
      this.paused = false;
    },
    destroy() {
      this.destroyed = true;
    },
    setTimeout(ms, cb) {
      if (cb) this.on("timeout", cb);
    },
  });
  const download = Object.assign(new EventEmitter(), {
    writableLength: 0,
    parts: [],
    ended: false,
    destroyed: false,
    write(chunk) {
      this.parts.push(chunk);
      this.writableLength += chunk.length;
      return accept;
    },
    end() {
      this.ended = true;
    },
    destroy() {
      this.destroyed = true;
    },
  });
  return { upload, download };
}
test("forwarding passes original buffers, pauses/resumes and removes all lifecycle listeners", () => {
  const { upload, download } = streams(false);
  const ended = [];
  const f = forwardMedia(upload, download, {
    onFinish: (...args) => ended.push(args),
  });
  const chunk = Buffer.alloc(4096);
  upload.emit("data", chunk);
  assert.equal(download.parts[0], chunk, "must not copy or concatenate media");
  assert.equal(upload.paused, true);
  assert.equal(f.snapshot().pauses, 1);
  download.writableLength = 0;
  download.emit("drain");
  assert.equal(upload.paused, false);
  upload.emit("end");
  assert.deepEqual(ended, [["ended", true]]);
  assert.equal(download.ended, true);
  assert.equal(f.snapshot().closed, true);
  for (const name of ["data", "end", "aborted", "error", "timeout"])
    assert.equal(upload.listenerCount(name), 0);
  assert.equal(download.listenerCount("drain"), 0);
  assert.equal(download.listenerCount("close"), 0);
});
test("stalled consumers close independently; old deadline cannot close a replacement", async () => {
  const a = streams(false),
    b = streams(true);
  const endings = [];
  const old = forwardMedia(a.upload, a.download, {
    stallMS: 15,
    onFinish: (r) => endings.push(r),
  });
  a.upload.emit("data", Buffer.alloc(100));
  old.close("reset");
  const replacement = forwardMedia(b.upload, b.download, {
    stallMS: 15,
    onFinish: (r) => endings.push(r),
  });
  b.upload.emit("data", Buffer.alloc(100));
  await sleep(30);
  assert.equal(replacement.snapshot().closed, false);
  assert.deepEqual(endings, ["reset"]);
  assert.equal(a.download.listenerCount("drain"), 0);
  const slow = streams(false);
  const stalled = forwardMedia(slow.upload, slow.download, { stallMS: 15 });
  slow.upload.emit("data", Buffer.alloc(100));
  await sleep(30);
  assert.equal(stalled.snapshot().closed, true);
  assert.equal(slow.upload.destroyed, true);
  assert.equal(replacement.snapshot().closed, false);
  replacement.close();
});
test("buffer cap, upload error, idle and close finish once with bounded retention", () => {
  for (const event of ["error", "aborted", "timeout"]) {
    const { upload, download } = streams();
    let finished = 0;
    const f = forwardMedia(upload, download, { onFinish: () => finished++ });
    upload.emit(event);
    f.close();
    assert.equal(finished, 1);
    assert(download.destroyed);
  }
  const { upload, download } = streams();
  const f = forwardMedia(upload, download, { maxBufferedBytes: 100 });
  download.writableLength = 90;
  upload.emit("data", Buffer.alloc(20));
  assert.equal(f.snapshot().bytes, 0);
  assert.equal(f.snapshot().closed, true);
});
