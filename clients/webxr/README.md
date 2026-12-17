# WebXR client

The WebXR host shares portable ClientCore with Specs and renders through Three.js/XR Blocks.
Use Node 22 (`nvm use` at repository root) and Python 3.12 for backend tooling.

## Development

Run `npm ci`, then `npm run dev` for HTTPS development. `npm run build` checks types and builds production assets. Run `npm test` for unit tests and `npm run test:integration` for browser integration.

The browser service and ARModule have independent lifetimes. The shipped browser page uses the service's same-origin `/ar` backend route and paired bulk proxy; it has no remote PIN entry flow. The server-side PIN gateway remains available to explicit API consumers. Multiple clients can connect to the same backend; ARModule grants editing authority separately.

Toggle the circular map with the map icon in the main menu header. The button turns yellow when the map is open. Robot selection leaves its visibility unchanged. The navigation map subscribes while it is open and supports hand and controller interaction for goals, panning, scaling and recentering. The shared bulk transport reuses acknowledged occupancy grids when only dynamic map data changes. Go2 recording replay can display a map without enabling live navigation motion.

For physical XR use, trust the HTTPS certificate on the headset and ensure it can reach the browser service on the LAN. Supported headset profiles are Quest 3 and Quest 3S. Browser fixtures verify application behavior, not physical tracking, camera quality, or device performance.

## Quest microphone checks

Open the client directly over trusted HTTPS on the headset. Microphone capture uses
[`getUserMedia`](https://www.w3.org/TR/mediacapture-streams/) and requires a secure
context and permission for the current origin. Check Browser's microphone permission
in headset app settings and the site's microphone permission in Browser. After a
denial, restore the permission and retry recording; repeated clicks cannot override
a saved denial. If embedding the client, the parent permissions policy must also
allow microphone access.

Connect to an agent-enabled ARModule. The server uses the existing
`OPENAI_API_KEY` for OpenAI transcription with `gpt-live-transcribe` and AI reply
audio with `gpt-realtime-2.1-mini`. The server needs outbound network access to
OpenAI. Keep the key on the server.

In Agent mode, hold the prompt field with the robot deselected to dictate a
draft, or select the robot to start continuous listening and submit speech
automatically after a pause. Verify microphone permission recovery, release
during dictation, continuous listening and the Agent status line on the actual
headset. See the [physical voice and stop checks](../../docs/physical-testing.md#agent-voice-and-stop-checks).

See the [project README](../../README.md), [contributor guide](../../CONTRIBUTING.md), and [integration contract](../../tools/integration-tests/README.md). Follow [AGENTS.md](../../AGENTS.md#commit--pull-request-guidelines) for the final validation checkpoint and focused follow-up checks.
