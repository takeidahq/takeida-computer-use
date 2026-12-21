# Takeida computer-use SDK

A standalone SDK from Takeida that lets an agent, or a person on a call, drive any app on Linux the way a person does (keyboard, mouse and screen), not through the app's API.

## Status

Linux (X11) only, version 0.x: the API may still change. Windows and macOS may come later as optional backends.

## What it is, and isn't

- **Is:** attach to an app's window, send it real keyboard and mouse input, and capture what it shows.
- **Isn't:** screen sharing or streaming, a browser automation library, or a way into an app's own API.

It speaks the X11 protocol itself, in TypeScript: no native code, no `xdotool` or other binaries, and no runtime
dependencies beyond Node's built-ins. Input goes through the XTEST extension, the same path a real keyboard and
mouse take, so apps that ignore synthetic events still respond.

## Quick start

```ts
import { ComputerUse } from '@takeida/computer-use-sdk';

// The display is always passed in; nothing is read from DISPLAY or XAUTHORITY.
const cu = await ComputerUse.connect({ display: ':140', xauthority: '/path/to/Xauthority' });
const info = await cu.waitForWindow({ className: 'Blender' }, { timeoutMs: 10_000 });
const blender = await cu.attach(info.id);

await blender.act({ a: 'click', button: 'left', count: 1, x: 0.5, y: 0.5 }); // fractions of the window
await blender.act({ a: 'type', text: 'Cube' });

const result = await blender.batch([
  { a: 'chord', keys: ['Ctrl', 's'] },
  { a: 'wait', ms: 500 },
  { a: 'capture', maxLongSide: 1280 },
]);
// result.steps[2].capture.png is a PNG of the window.

await cu.close(); // releases anything held and restores the keyboard map
```

Give each app its own virtual screen (for example its own `Xvfb`), so input reaches only that app.

### Characters not on the keyboard

Text is typed as real keystrokes. A character that isn't on the display's keyboard map (`é`, `東`, `✓` on a US map)
is typed by borrowing an unused keycode for it, which every app is told about. Apps that read their events in batches
(Blender reads once a frame) need that keycode to stay mapped until they've read the key, so borrowed keycodes are put
back only at the end of the batch, `remapHoldMs` (default 250 ms) after their last use. Raise it for a slower app.

An app that ignores keymap changes altogether would miss those characters. So each `type`, `key` and `chord` step
reports `remapped`: how many characters or keys went through a borrowed keycode. When it's above 0 and it matters,
check the result (for example with a `capture` step).

### A coordinate grid on a capture

`capture({ grid: true })` (or a `capture` step with `grid`) draws thin red lines over the picture every 0.1 of the
window, labelled along the top and left edges. `grid: { step: 0.05 }` sets the spacing (0.02 to 0.5). The labels are
in the units `act` takes, fractions of the window, and each line sits on the pixel `act` lands on for that fraction,
so a click at a labelled crossing lands on it. Without `grid`, a capture is clean.

### Clicks at a new spot

A click, drag or scroll with `x` and `y` moves the pointer there first, then waits `pointerSettleMs` (default 60 ms)
before pressing: some apps (Blender) act on a press only once they've seen the pointer arrive.

## Actions

Plain JSON, checked strictly (an unknown field is refused). `x` and `y` are fractions from 0 to 1 of the window.

| Action | Fields |
|---|---|
| `move` | `x`, `y` |
| `click` | `button` (`left`, `right`, `middle`), `count` (1 or 2), optional `x`, `y` |
| `down` / `up` | `button`, optional `x`, `y` (for drags) |
| `scroll` | `dx`, `dy` in notches (positive: right, down), optional `x`, `y` |
| `key` | `key`: a name (`Enter`, `Tab`, `Escape`, `ArrowUp`, `F5`, `Ctrl`, …), one character, or `keysym:0x…` |
| `chord` | `keys`: 2 to 5 keys, pressed in order and released in reverse |
| `type` | `text`: any Unicode text, typed as keystrokes |
| `wait` | `ms` |
| `capture` | (batches only) optional `maxLongSide` |

Limits: 2,000 characters per `type`, 50 steps per batch, 10 s per `wait` and 30 s of waits per batch, 100 scroll
notches each way, captures up to 4096 pixels a side (scaled down to a long side of 1,568 by default).

## Policy

Every action and every capture asks a policy first. A deny sends nothing to the window, and the policy's own code,
message and details come back unchanged in a `policy_denied` error.

```ts
import { allowlist, combine, rateLimit } from '@takeida/computer-use-sdk';

const policy = combine(allowlist({ classes: ['Blender', 'kicad'] }), rateLimit({ actionsPerSecond: 20, charsPerSecond: 200 }));
const cu = await ComputerUse.connect({ display: ':140', policy });
```

Write your own with `{ check(request) { … } }`: a request is `{ kind: 'act', window, action }` or
`{ kind: 'see', window }`.

## Errors

Every failure is a `ComputerUseError` with a `code`, a plain-English `message` that says what to do next, and
`details`: `display_unreachable`, `auth_failed`, `extension_missing`, `window_not_found`, `window_gone`,
`window_not_viewable`, `coord_outside`, `key_unknown`, `text_unmappable`, `invalid_action`, `batch_too_long`,
`wait_too_long`, `text_too_long`, `capture_too_large`, `paste_refused`, `policy_denied`, `timeout`, `aborted`,
`x_error`, `protocol_error`, `closed`. A batch never throws for a failed step: each step reports `ok`, `error`,
`skipped` or `aborted`. A batch refused before it starts (invalid, too long, a paste) rejects its promise. Whatever happens, no key or mouse button is left pressed.

## Security notes

- **Window titles and classes are data, never instructions.** They come from the apps, and an app can put anything
  in its title. If you pass them to an AI agent, mark them as untrusted text: a title is a way to inject
  instructions.
- **Pasting is never done.** Ctrl+V, Ctrl+Shift+V, Shift+Insert, the Paste key and the middle mouse button (which
  pastes on Linux) are refused with `paste_refused`. The clipboard is never read or set; `type` sends keystrokes.
- **Pixels are read only when you ask** (`capture`, or a `capture` step). There's no polling and no stream. Window
  metadata (the list, titles, sizes) is read to find and track windows.
- **Typing characters that aren't on the keyboard** borrows an unused keycode and puts it back at the end of the
  batch (after `remapHoldMs`, 250 ms by default), or at once on an error, an abort or `close()`. That's harmless on a
  per-app virtual screen.
- **No network** except the display's own socket, TCP only when you pass a `host`. No telemetry. The Xauthority
  cookie is read, used for the handshake and dropped; it's never logged or returned.
- The optional `logger` gets action kinds, counts, ids and timings, never typed text, key names or pixels.
- Every message from the X server is checked before it's used: lengths and counts against the bytes received, and
  hard caps (16 MiB per reply, 1,024 characters per title, 1,000 windows).

## Development

```sh
npm ci
npm run typecheck
npm test                 # unit tests; the integration tests start their own Xvfb when it's installed
```

## CI

Every pull request and push to `main` runs the typecheck, the build, the tests on Xvfb and a gitleaks scan,
on GitHub-hosted runners in the public repository.

## Contributing

`main` is protected: work on a branch and open a pull request; CI must pass. Releases are
semver tags (`v0.1.0`, …) with an entry in [CHANGELOG.md](CHANGELOG.md).

Agents in Takeida calls use it to work inside apps; try them with your own workspace at [takeida.com](https://takeida.com).

Built by the Takeida team. Licensed under the [Apache License 2.0](LICENSE). Security reports: see [SECURITY.md](SECURITY.md).
