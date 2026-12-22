# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Releases are tagged `vMAJOR.MINOR.PATCH`.

## [Unreleased]

## [0.2.2] - 2026-12-22

### Added
- `WindowHandle.moveTo(x, y)`: the pointer to a point of the window and nothing else: no raise, no focus, no hold. It
  streams a person's pointer over a shared window (hover, tooltips, menus that open on hover) many times a second. It
  is asked of the policy like any act, bypasses the batch queue (never waits behind typing), and waits only for a
  pointer step under way, so a press always lands where it was aimed. Clicks and keys keep act's full checks.

### Fixed
- A click or scroll is held, not sent, when the window's top-level isn't found among the root's windows (it moved or
  went while checked): fail closed.

## [0.2.1] - 2026-12-22

### Fixed
- Input goes only to the attached window, whatever else opens on the display (a page's popup, a window that takes the
  focus). Before EVERY input step, not only a batch's first, the window is raised and focused (outside any hold, so a
  window manager can act), then, with the display held (GrabServer), checked (it holds the focus; for a step at a
  point, nothing else is on top of it) and only then sent. So nothing can change between the check and the input.
  Text is checked and sent the same way for every character, held per character, never for the whole text.
- A step whose window can't be made the target is retried a few times, then fails as `focus_lost` (for text, with
  `typed` saying how much went). Nothing is sent then: input is never sent blind.
- The pointer's settle before a press is waited outside the hold, never inside it.
- When the focus is PointerRoot or None, or another window goes while it's checked, that counts as "not this window",
  never as "this window is gone".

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
