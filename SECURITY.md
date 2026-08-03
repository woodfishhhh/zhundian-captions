# Security Policy

## Current Status

Zhundian Captions (`准点字幕`) is a research prototype and has no supported production release yet. Security reports should still be treated as private, especially when they involve provider credentials, signed platform URLs, browser permissions, captured audio, or user account state.

Report suspected vulnerabilities through [GitHub private vulnerability reporting](https://github.com/woodfishhhh/zhundian-captions/security/advisories/new). Do not open a public issue containing a working exploit, credential, cookie, signed URL, or captured user media.

## Credential Rules

- Provider keys must come from environment variables or a trusted local/server relay.
- Keys must never be bundled in a browser extension or exposed to page/content-script context.
- Logs and artifacts must redact authorization headers, cookies, query signatures, and provider secrets.
- Browser builds should use short-lived, scoped sessions issued by a backend rather than permanent provider keys.
- A leaked credential must be revoked and rotated; removing it from the latest file is not sufficient.

## Media And Browser Boundaries

- Request only the host permissions needed by the active platform adapter.
- Capture audio only after an explicit user action and clearly indicate when capture is active.
- Do not attempt to extract DRM keys or bypass EME/output protection.
- Treat platform media URLs and cookies as sensitive even when their lifetime is short.
- Keep local relay endpoints bound to loopback by default and authenticate any non-loopback deployment.

The user-facing data-handling contract is maintained in [privacy documentation](docs/privacy.md).
