# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Releases are tagged `vMAJOR.MINOR.PATCH`.

## [Unreleased]

## [0.2.0] - 2026-12-21

### Added
- A coordinate grid on a capture: `grid: true` or `{ step }` draws red lines every step of the window (default 0.1),
  labelled in the units `act` takes, so a click at a labelled crossing lands on it. Clean stays the default. Drawn on
  the raw pixels with a built-in digit font; no new dependencies.

## [0.1.0] - 2026-12-21

### Fixed
- Characters typed through a borrowed keycode reach apps that read their events in batches (Blender): borrowed keycodes
  stay mapped until the end of the batch, `remapHoldMs` after their last use, and typing waits for the server's
  MappingNotify before the key. Each `type`, `key` and `chord` step reports `remapped`.
- A click, drag or scroll at a new spot waits `pointerSettleMs` between the motion and the press.
- `batch()` is async: a refused batch rejects its promise instead of throwing.

### Added
- gitleaks secret scan on every pull request and push (full history, pinned binary).
- Repository skeleton: TypeScript package, tests on Xvfb in CI, Apache-2.0 licence, security policy.
- Linux backend over the X protocol, in TypeScript with no runtime dependencies: list and wait for windows (with or
  without a window manager), attach, real input through XTEST (move, click, drag, scroll, keys, chords, Unicode
  typing), window capture as PNG, and batches with one result.
- A pluggable policy (`allowAll`, `allowlist`, `rateLimit`, `combine`) asked before every action and capture.
- Typed errors with plain-English messages; paste refused; strict limits on every action.

[Unreleased]: https://github.com/takeidahq/takeida-computer-use/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/takeidahq/takeida-computer-use/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/takeidahq/takeida-computer-use/releases/tag/v0.1.0
