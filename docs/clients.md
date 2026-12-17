# AR clients

ClientCore is the portable TypeScript layer in `clients/core/src`. Its session and feature owners handle the protocol, collaboration, localization, navigation and manipulation intent, and shared presentation decisions. Keep Lens Studio and Three.js APIs out of Core. Each host owns SDK input, camera and media, scene objects, coordinate adaptation and resource cleanup.

The host opens the control and bulk connections. Core assembles protocol data into session and feature state. Host presenters read that state, translate user input into intent and render the result. The [wire contract](../dimos-ar/PROTOCOL.md#coordinate-conventions) uses metres and a Z-up, X-forward basis. WebXR uses metres and Y-up. Lens uses centimetres and Y-up. Convert at the host boundary and keep camera optical transforms distinct from object pose transforms.

## Navigation and agent controls

- **Wrist menu.** Raise your palm to open the menu. Drag it to pin it in place. Lower and raise your palm to bring the pinned menu back to your hand. Turning the palm down hides the menu only while it follows that hand.
- **Re-localize.** Open the localization step to see captured image counts and elapsed processing time. Skip or back out to keep the previous alignment if its tracking reference is still valid.

- **Go2 precision movement.** Grab the sphere on the dotted robot marker to cancel navigation. The laser stays attached to the live marker. Move your hand or aim away from the initial grab to drive in that direction without turning. The first 1 cm is neutral. Speed increases up to an 8 cm displacement. Hold the offset to keep moving, return to center to stop, or release to stop and give up control. Vertical movement has no effect on the walking joystick.
- **Navigation.** After alignment, drag the spatial navigation marker to move the live goal. Dragging sends updates while held and releasing leaves the final goal active. Use the map button in the main menu header to open or close the circular map. It turns yellow while open. Without a map feed, the circle stays empty. Selecting or deselecting a robot leaves the map unchanged. Set a destination from the map or use the joystick for direct drive. The route overlay shows the active path. Use the goal's cancel control to cancel navigation.
- **Wrist-following map.** Use the opposite hand to interact with the map. The menu and map continue to follow the supporting wrist during presses and drags. The map stays below the tallest menu layout when you switch tabs. Drag either rim handle to resize the circle. After detaching the menu, you can pull both handles to resize or pinch the map face with two hands to zoom and rotate.
- **Dictate a draft.** In Agent mode with the robot deselected, hold the prompt field, speak, and release. Wait for transcription to finish, review the draft, and use Send.
- **Check the Specs microphone.** After skipping setup or enabling Debug without a connected agent, hold Your message to see the local input level. No audio leaves the device in this preview. It cannot transcribe, send commands or recognize STOP.
- **Mute replies.** The Agent voice button below the reply and the button in Settings control the same audio preference. Muting stops spoken replies and interface sounds while preserving text and microphone input.
- **Talk to the selected robot.** Selecting the robot in Agent mode starts continuous listening when speech is available and microphone access is granted. Speak a question or an action request for the active blueprint. After one second of silence the client commits the audio and sends the final transcript. Speaking again interrupts playback. While the agent is busy, the latest new prompt waits for the current turn to finish. Closing the menu leaves a selected robot listening. Deselect it or leave Agent mode to end capture.
- **Read the indicators.** In Agent mode, the Go2 or arm marker shows Agent idle, Agent listening, Agent thinking, or Agent responding below the machine state. The reply field shows animated “Thinking…” until the reply arrives. The activity line continues to report Idle, Planning, Executing, or Stopped. The Agent menu reports speech progress and shows the written reply.
- **Emergency Stop.** Both clients can request a stop when active transcription recognizes the word “stop,” including during dictation. The voice path depends on capture, recognition and server connectivity. WebXR suppresses interface sounds during capture, so check the displayed stop state and the robot itself. Use the on-screen Emergency Stop when available and keep physical stop controls within reach.

## WebXR

WebXR reads Core source directly. Start with `clients/webxr/src/main.ts` and follow the composition into `DimOSWebXRClient` and `WebXRApp`. The Vite server proxies both WebSocket lanes to local ARModule. Use the launcher or follow the [WebXR setup and HTTPS certificate instructions](../clients/webxr/README.md) on the headset. Use the [calibration guide](../clients/webxr/CALIBRATION.md) for measured camera setup.

ARModule uses the existing server-side `OPENAI_API_KEY` for both clients’ transcription with `gpt-live-transcribe` and AI reply audio with `gpt-realtime-2.1-mini`. The server needs outbound network access to OpenAI. Both clients need microphone permission and a connection to ARModule. WebXR requires trusted HTTPS. Specs uses native microphone and output tracks for PCM audio. Neither client stores the OpenAI key.

## SPECS

SPECS is the Lens client for Specs. Hydrate Git LFS and open [the project](../clients/specs/specs-dimos-ar.esproj) in Lens Studio 5.15.4 for Specs 2024. Wait for package import and TypeScript compilation. Send the Lens to the headset and use the launcher host IP and PIN.

The production scene is `clients/specs/Assets/Scene.scene`. The `DimOSSpecsClient` component composes `SpecsRuntimeCoordinator` and the native input and presentation components. Follow the component inputs in Lens Studio to inspect scene wiring. Use Lens Studio MCP to edit scenes and preserve existing asset identities. The Integration Test Harness must have Auto Run off for normal use and deployment.

SPECS consumes the checked-in `DimOSARClient.lspkg`, including Core script metadata. Edit Core at its canonical source and run the [package sync workflow](../clients/specs/AGENTS.md#specs-core-package-updates) before Specs validation. The read-only `check` command verifies package parity without an editor. Core and WebXR tests consume raw source, while Specs host tests consume the archive. Follow the [native tooling guide](../clients/specs/tools/README.md) for editor checks and [physical testing](physical-testing.md) for headset and robot checks.
