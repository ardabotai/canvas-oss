import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
test('native WebKit callback gate finishes once, times out, and cancels promptly', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nova-media-deadline-'));
  try {
    const harness = join(directory, 'Checks.swift');
    await writeFile(harness, `import Foundation
@main enum Checks {
  @MainActor static func main() async throws {
    let immediate = MediaCallbackDeadline<Int>()
    let first = try await immediate.wait(milliseconds: 200) { finish in finish(7); finish(99) }
    precondition(first == 7, "duplicate completion changed the result")
    let late = MediaCallbackDeadline<Int>()
    var deliver: ((Int) -> Void)?
    let started = Date()
    do { _ = try await late.wait(milliseconds: 30) { deliver = $0 }; preconditionFailure("missing timeout") }
    catch is MediaCallbackError {}
    precondition(Date().timeIntervalSince(started) < 0.8, "deadline was not bounded")
    deliver?(42); deliver?(43)
    let cancelled = MediaCallbackDeadline<Int>()
    let task = Task { @MainActor in try await cancelled.wait(milliseconds: 5000) { _ in } }
    await Task.yield()
    let cancellationStarted = Date(); task.cancel()
    do { _ = try await task.value; preconditionFailure("missing cancellation") }
    catch is CancellationError {}
    precondition(Date().timeIntervalSince(cancellationStarted) < 0.3, "cancellation waited for a callback")
    let barrier = MediaCallbackDeadline<Int>()
    let barrierTask = Task { @MainActor in try await barrier.wait(milliseconds: 5000) { _ in } }
    await Task.yield(); barrier.cancel()
    do { _ = try await barrierTask.value; preconditionFailure("missing barrier cancellation") }
    catch is CancellationError {}
    let alreadyCancelled = MediaCallbackDeadline<Int>()
    let early = Task { @MainActor in try await alreadyCancelled.wait(milliseconds: 5000) { _ in preconditionFailure("cancelled work started") } }
    early.cancel()
    do { _ = try await early.value; preconditionFailure("missing early cancellation") }
    catch is CancellationError {}
    print("5 native callback deadline checks passed")
  }
}
`);
    const source = fileURLToPath(new URL('../Sources/LensNextApp/MediaCallbackDeadline.swift', import.meta.url));
    const executable = join(directory, 'checks');
    await exec('xcrun', ['swiftc', '-swift-version', '5', source, harness, '-o', executable], { timeout: 30_000 });
    const { stdout } = await exec(executable, [], { timeout: 10_000 });
    assert.match(stdout, /5 native callback deadline checks passed/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('pending authentication survives account suspension and clears independently for each surface', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nova-media-auth-handoff-'));
  try {
    // Compile the production handoff state itself, without starting WebKit or
    // touching the user's provider profile or the shared SwiftPM build.
    const host = await readFile(new URL('../Sources/LensNextApp/MediaCompatibilityHost.swift', import.meta.url), 'utf8');
    const handoff = host.match(/^struct MediaAuthenticationHandoff \{[\s\S]*?^\}/m)?.[0];
    assert.ok(handoff, 'production authentication handoff type is missing');
    const source = join(directory, 'Handoff.swift');
    const harness = join(directory, 'Checks.swift');
    await writeFile(source, handoff);
    await writeFile(harness, `@main enum Checks {
  static func main() {
    var handoff = MediaAuthenticationHandoff()
    precondition(!handoff.isActive(mainIsAuthentication: false, popupIsAuthentication: false), "ordinary navigation was suppressed")

    // Policy admits an account URL before WKWebView.url changes. A synchronous
    // account suspension must preserve that pending navigation.
    handoff.begin("main")
    precondition(handoff.isActive(mainIsAuthentication: false, popupIsAuthentication: false), "pending main auth would be stopped")
    handoff.finish("popup")
    precondition(handoff.isActive(mainIsAuthentication: false, popupIsAuthentication: false), "unrelated popup completion released main handoff")

    // Opener completion cannot release a pending authentication sheet.
    handoff.begin("popup"); handoff.finish("main")
    precondition(handoff.isActive(mainIsAuthentication: false, popupIsAuthentication: false), "opener completion released popup handoff")

    // A cancelled provisional auth navigation releases suppression when no
    // other pending or committed authentication surface remains.
    handoff.finish("popup")
    precondition(!handoff.isActive(mainIsAuthentication: false, popupIsAuthentication: false), "cancelled handoff left suppression stuck")

    // A commit clears provisional ownership, but actual auth URLs still gate
    // automation until navigation leaves that surface or the sheet closes.
    precondition(handoff.isActive(mainIsAuthentication: true, popupIsAuthentication: false), "committed main authentication was exposed")
    precondition(handoff.isActive(mainIsAuthentication: false, popupIsAuthentication: true), "committed popup authentication was exposed")
    precondition(!handoff.isActive(mainIsAuthentication: false, popupIsAuthentication: false), "returned provider remained suppressed")

    // Repeated redirects on one surface are a state, not a counter that can
    // require multiple completions and permanently suppress the app.
    handoff.begin("main"); handoff.begin("main"); handoff.finish("main")
    precondition(!handoff.isActive(mainIsAuthentication: false, popupIsAuthentication: false), "repeated auth policy checks leaked a handoff")
    print("6 native authentication handoff checks passed")
  }
}
`);
    const executable = join(directory, 'checks');
    await exec('xcrun', ['swiftc', '-swift-version', '5', source, harness, '-o', executable], { timeout: 30_000 });
    const { stdout } = await exec(executable, [], { timeout: 10_000 });
    assert.match(stdout, /6 native authentication handoff checks passed/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
