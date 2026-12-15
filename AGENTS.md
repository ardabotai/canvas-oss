# canvas

- Core canvas gives agents a programmable screen. Keep premade/community interfaces in optional extensions.
- Agents author HTML/CSS/JavaScript or React. Use private preview → inspect → publish for new interfaces; update data and live drawing in place afterward.
- Ask which computer should do rendering. Keep the heavy browser/rendering work on that host; thin displays decode video/audio.
- Preserve independent screen sessions, revocation, and compatibility identifiers. Never take over a busy display for tests.
- Brand chrome is lowercase, grayscale, minimal, and spacious. Do not transform authored content, URLs, code, or pairing credentials.
- Keep secrets, pairing codes, device credentials, signing keys, runtime state, and private screenshots out of logs and Git.
- Read nested AGENTS.md files. Web uses Next 16; consult its installed guides before changing framework APIs.
- Run relevant Web tests/typecheck/build, Rust tests, relay tests, and Android build for changes in those areas. Separate synthetic checks from physical device evidence.
- Use a disposable local stack for development. Deploy only to services you are authorized to manage.
- Verify the target and release revision, check for active sessions, preserve production volumes, credentials and existing downloads, and keep the previous release available for rollback. Verify public health and the changed behavior after deployment using disposable sessions. Roll back a failed release.
- Follow [CONTRIBUTING.md](CONTRIBUTING.md) and use your own Git identity for contributions.

## Delegated private-control authority

Explicit display pairing delegates the user's control authority to their agent.
The paired agent may issue a short-lived, single-use direct-control link; no
separate owner account or physical-frame enrollment is required. Anyone holding
an unredeemed bearer link, including its issuing agent, can redeem first. Never
claim malicious-agent isolation. Bind redemption to a browser session, expire and
revoke grants, pause ordinary agent observation/control during takeover, and keep
private input/frames/credentials out of logs and ordinary tool results. Provider
accounts and protected media require separate qualification/authorization.
