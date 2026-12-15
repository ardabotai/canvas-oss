# Reporting a security issue

Send a private report to [support@ardabot.ai](mailto:support@ardabot.ai)
with the subject **Canvas security report**. Avoid disclosing vulnerabilities
in a public issue, discussion or pull request.

Include the affected revision, client and server versions, what you expected,
what happened and how to reproduce it on a disposable local screen. Replace
all sensitive values with placeholders. Omit live pairing links, QR codes,
control tokens, browser cookies, device credentials, screenshots of private
content, signing keys and raw state files.

Test only systems you own or have permission to test. Use the
[local stack](docs/local-development.md) and an empty browser profile.

## If a pairing link or token was exposed

Choose **··· → Disconnect** on the affected screen and confirm the screen
can pair again. This revokes the old pairing. Keep the new QR private.
Inactivity only changes the overlay. It does not revoke access. If a server
key was exposed, contact the operator before changing it. The key also
protects persisted pairing data.
