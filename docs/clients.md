# AR clients

ClientCore is the portable TypeScript layer in `clients/core/src`. Its session and feature owners handle the protocol, collaboration, localization, navigation and manipulation intent, and shared presentation decisions. Keep Lens Studio and Three.js APIs out of Core. Each host owns SDK input, camera and media, scene objects, coordinate adaptation and resource cleanup.

The host opens the control and bulk connections. Core assembles protocol data into session and feature state. Host presenters read that state, translate user input into intent and render the result. The [wire contract](../dimos-ar/PROTOCOL.md#coordinate-conventions) uses metres and a Z-up, X-forward basis. WebXR uses metres and Y-up. Lens uses centimetres and Y-up. Convert at the host boundary and keep camera optical transforms distinct from object pose transforms.

## WebXR

WebXR reads Core source directly. Start with `clients/webxr/src/main.ts` and follow the composition into `DimOSWebXRClient` and `WebXRApp`. The Vite server proxies both WebSocket lanes to local ARModule. Use the launcher or follow the [WebXR setup and HTTPS certificate instructions](../clients/webxr/README.md) on the headset. Use the [calibration guide](../clients/webxr/CALIBRATION.md) for measured camera setup.

## SPECS

SPECS is the Lens client for Spectacles. Hydrate Git LFS and open [the project](../clients/specs/spectacles-dimensional-os.esproj) in Lens Studio 5.15.4 for Spectacles 2024. Wait for package import and TypeScript compilation. Send the Lens to the headset and use the launcher host IP and PIN.

The production scene is `clients/specs/Assets/Scene.scene`. The `DimOSSpecsClient` component composes `SpecsRuntimeCoordinator` and the native input and presentation components. Follow the component inputs in Lens Studio to inspect scene wiring. Use Lens Studio MCP to edit scenes and preserve existing asset identities. The Integration Test Harness must have Auto Run off for normal use and deployment.

SPECS consumes the checked-in `DimOSARClient.lspkg`, including Core script metadata. Edit Core at its canonical source and run the [package sync workflow](../clients/specs/AGENTS.md#specs-core-package-updates) before Specs validation. The read-only `check` command verifies package parity without an editor. Core and WebXR tests consume raw source, while Specs host tests consume the archive. Follow the [native tooling guide](../clients/specs/tools/README.md) for editor checks and [physical testing](physical-testing.md) for headset and robot checks.
