# Local Meet Capture

## Local regression checks

Run `node --test` with Node 20 or newer. The synthetic worker tests cover
concurrent caption/chat writes, recovery after a failed write, and capture
while a Markdown save dialog is open. They do not verify a live Meet session.

This is a local-first Chrome extension prototype that copies the most useful part of the Fireflies Google Meet flow:

1. A content script runs on `meet.google.com`.
2. It injects a page-context Redux capture script and boots local adapters.
3. Each adapter emits normalized events into a shared runtime.
4. The background worker stores everything in `chrome.storage.local`.
5. The popup lets you inspect and export the captured meeting as Markdown or JSON.

## What Fireflies appears to do

From the inspected extension bundles:

- installed older bundle: `/Users/markfreese/Library/Application Support/Google/Chrome/Default/Extensions/meimoidfecamngeoanhnpdjjdcefoldn/6.3.9_0`
- updated archive: `/Users/markfreese/Library/Application Support/Google/Chrome/Default/Extensions/meimoidfecamngeoanhnpdjjdcefoldn.zip`
  - `6.4.0_0`
  - `6.4.1_0`

the key capture path is:

- `gmeetUserPanel.12259ce7.js`
  - emits `add-captions`
  - emits `add-chat-message`
  - observes Meet speaker and caption state
- `background.cdd50369.js`
  - receives those messages
  - stores caption/chat data in IndexedDB
  - later uploads transcript and chat artifacts

There is also a deeper capture path in the background bundle that appears to decode Google Meet data-channel messages and use DOM fallback paths when needed. This prototype now mirrors that more closely by combining a page-context Redux path with a simpler DOM backup path that is easier to own and extend.

## Current architecture

The prototype now has an explicit adapter seam:

- `google-meet-redux`
  - injects a page script into Meet
  - attaches to `window.wcCTX()?.reduxStore`
  - reads `state.newLiveTranscription.newLTMessage`
  - remains the highest-confidence capture path
- `dom-observer`
  - runs in parallel as a backup capture source
  - covers cases where Redux misses an update or breaks silently
  - relies on source-agnostic dedupe in the background worker

The shared runtime is responsible for:

- meeting metadata
- normalized message envelopes
- adapter source ids
- background handoff

## Version comparison notes

I compared the installed `6.3.6_0`, `6.3.8_0`, and `6.3.9_0` bundles, then re-checked the updated `6.4.0_0` and `6.4.1_0` archive. The capture pipeline is still more stable than the overall bundle hashes suggest.

Stable across `6.3.6` through `6.4.1`:

- The Meet content script still emits the same background message names:
  - `add-captions`
  - `add-chat-message`
- The Meet speaker detection hook still depends on the same internal Google Meet marker:
  - `__soy.key.includes("speakerAware")`
- The deeper Meet transcript path still uses the same protobuf/data-channel capture flow:
  - `CollectionMessage.decode(...)`
  - `CaptionWrapper.decode(...)`
  - `proxyPeerConnection.createDataChannel("captions", ...)`
- The background pipeline still stages the same export artifacts:
  - `chat.json`
  - `raw.transcript.json`
  - GraphQL `uploadTranscript(...)`

Changed across versions:

- `manifest.json` hash changes each release, but the meaningful permissions and host access stayed the same through `6.4.1`.
- `gmeetUserPanel.12259ce7.js` and `background.cdd50369.js` hashes changed every version, even though the important capture strings above stayed stable.
- `realtimePanel.d82a9bf0.js` was byte-identical through `6.3.9`, but it changed in `6.4.0` and again in `6.4.1`.
- Content script ordering and resource ordering in `manifest.json` shifted slightly, which looks like bundler churn rather than a capture-model change.

Current conclusion:

- No functional update to this prototype is required from the `6.4.x` Fireflies inspection alone.
- Compared with the separate Delfina implementation, this project was missing the stronger page-context Redux path and Markdown export flow. Those are now incorporated.
- Redux and DOM capture now run together. The background worker suppresses near-duplicate caption events across sources so the backup path does not double-write routine transcript lines.
- The most defensible seam is still:
  - adapter-specific capture logic on the content side
  - normalized local event envelopes in our runtime
  - source-agnostic storage in the background worker
- `realtimePanel` should no longer be treated as a stable indicator by itself. The durable signals are the message names and the protocol-path markers listed above.

Implication for future-proofing:

- Treat DOM selectors and Google Meet internal attributes as brittle.
- Treat background message names and normalized event shapes as the stable seam.
- Keep storage and export logic independent from any one capture source.
- Plan for multiple capture adapters:
  - DOM observer adapter
  - data-channel / protocol adapter
  - optional fallback parser for chat-only capture

## Load it in Chrome

1. Open `chrome://extensions`
2. Enable Developer mode
3. Click `Load unpacked`
4. Select this folder:

`/Users/markfreese/Documents/Codex/2026-07-17/i-w/work/local-meet-capture`

## Current storage model

Each meeting is stored under a derived meeting id and includes:

- `captions[]`
- `chats[]`
- `systemEvents[]`
- `sources{}`
- `speakerProfiles{}`
- `exportState{}`
- `participants{}`
- `title`
- `url`
- timestamps

## Good next steps

- Implement the protocol adapter by intercepting:
  - `RTCPeerConnection.createDataChannel(...)`
  - XHR/fetch responses that carry Meet collection or caption payloads
- Add a lightweight compatibility check that records whether known capture markers are still present in newly inspected Fireflies builds.
- Replace `chrome.storage.local` with IndexedDB once you want larger histories.
- Add a connector layer that syncs exported meeting Markdown or JSON to Google Drive, Docs, or Sheets.
- Add an MCP bridge that reads stored meetings and forwards them to your own tools.
- Add a richer Google Meet parser if you want to mirror Fireflies' data-channel decoding more closely.
