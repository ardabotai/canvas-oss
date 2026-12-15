# Native CLI release checklist

- [ ] Build and package the candidate with `package-native-cli.py`.
- [ ] Require **release-gate-headless-render** on the exact candidate commit.
      A red, missing, canceled, or timed-out result blocks release. Run the
      `Nova Cast headless release gate` workflow; never waive extension_ready,
      zero-frame, paint, installation, or cleanup failures. Preserve its artifact
      with commit SHA, archive checksums, Chrome version, install and render
      evidence. Configure this status as required in the repository ruleset
      when this workflow lands.
- [ ] The gate must install via the packaged `install.sh` into a fresh home over
      SSH (`-T -x`), with no GUI/display server, developer checkout dependencies,
      helper overrides, or existing Nova state. It must use real headless Chrome,
      bind the canvas, execute `nova-cast render`, receive a browser paint receipt,
      observe rising audio/video counters and WebM bytes, then stop cleanly.
      The loopback mock receiver is permitted; never use a real TV in CI.
- [ ] Before publishing, run the same gate against the **final staged download
      directory** (install.sh, latest.json, SHA256SUMS, candidate archive). Compare
      archive checksums with CI; any repackaging or binary change requires a new
      passing gate. Example on a Linux Docker host:
      `sh Distribution/script/headless-release-gate.sh /absolute/staged/downloads /absolute/evidence`.
- [ ] Qualify the ARM64 macOS package over SSH on a Mac with no logged-in GUI
      user as well, using an isolated install and the loopback smoke. Linux CI
      proves the extension/capture/render install path, not Darwin runtime or
      physical receiver playback. Intel Mac and Windows still need their own
      platform qualification.
- [ ] Publish only qualified archives; retain release evidence and update release
      notes. Verify the public `install.sh`, `latest.json`, `SHA256SUMS` and archive
      URLs return 200 and match staged bytes before declaring the release ready.
      Physical Cast authentication, negotiation, and visible TV playback
      are separate checks with an explicitly selected idle device.
