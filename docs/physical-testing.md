# Physical testing

For an attended run, select your live robot under **Robot source** in the launcher. Put the host and headset on the same reachable network. Open the launcher WebXR URL and follow the [headset certificate instructions](../clients/webxr/README.md), or connect the Lens using the host IP and PIN. Check marker mounting and localization before judging alignment. For a software smoke test, use **Simulated Hardware** in the [launcher](../README.md#setup) to play the Go2 example or an OpenYAM `.db` recording. To simulate the arm without a recording, use the [OpenYAM mock commands](../dimos-ar/dimos/ar/manipulation/README.md#runtime-and-setup).

## Mobile robot · Go2

Put the Go2 on the same network and select its reachable IP in the launcher. Disconnect the Unitree app and other competing WebRTC clients before starting dimOS. If the robot reports a busy connection, check for another running client. Use a clear area, check alignment while stationary, and keep the robot's physical controls accessible during motion.

### Go2 precision movement acceptance

Repeat on Specs and WebXR in a clear area with an operator at the physical stop.
Check the following against measured movement and the server interaction log.

1. Hover through the bounding box. Verify that only the indicator grows, body selection still works, and the laser stays on the single odometry marker while held.
2. Start a short goal, then grab without dragging. Verify cancellation before any drive command, no drift and no restart on release. Try a second client goal while held and confirm rejection.
3. At two robot headings, try a small forward drag, a strafe and a diagonal. Verify direction, onset, recentering, stopping distance and the 0.12 m/s command cap. Record actual displacement and any firmware deadband. Vertical-only motion must never pitch the robot.
4. Release while moving. Check that the next goal is accepted and starts after the native teleoperation cooldown. Repeat with tracking loss and with Emergency Stop from the other hand. Resume only when clear and verify no automatic restart.

### Go2 localization acceptance

1. In WebXR, enable `?diagnostics=1` and record the Go2, ARModule, and headset timelines. Exercise short pose interruptions, a system overlay, headset removal and return, and Go2 reconnect. Verify that the headset review appears only after at least five seconds of continuous tracking loss in a previously aligned session.
2. Repeat a surveyed 2 m straight leg, its return leg, and a turn with the shipped 1.25× movement factor. Record the robot base and marker at each stationary stop. Compare the raw odometry, marker estimate, and accepted localization at common timestamps. Measure moving lag separately. Confirm that each accepted fix replaces the pose at capture time and that the next odometry segment starts there.
3. Exercise tag-only, VPS-only, and mixed configurations. In mixed mode, move past the correction threshold with the robot tag out of view and verify that the configured robot-camera VPS attempt occurs in the background. Check that the native route and navigation inputs remain usable.
4. For absolute VPS accuracy, register the surveyed site to the MultiSet map once using fixed landmarks. Sample held-out positions and headings for both the robot and headset cameras. Record calibration, capture time, provider and rejection outcomes, pose and heading error, and capture-to-result latency. Report median and 95th-percentile errors and count misses separately.
5. On each headset, pin the menu, lower your palm, then raise it again. Verify immediate recall without replaying the opening animation. In Agent mode, choose Re-localize. Verify the camera preview, image count, elapsed detection time and retry countdown. Test Skip, Back and a successful fix separately. Confirm mode retention and automatic correction after cancellation.
6. With only marker localization enabled and a valid tag alignment, move at least 3 m horizontally from the robot and return within 2 m with the tag in view. Verify that the first successful three-frame tag capture ends the approach correction without restarting setup. Repeat with the tag out of view and verify that the approach window ends after at most three attempts while the accepted alignment and native navigation remain usable.
7. With a saved map, compare the first global match attempt, settled placement and local loop closures against the marker at surveyed stops. Verify a valid large correction applies in full. Record capture and transfer times separately from detector runtime.

### Go2 navigation acceptance

1. In Manual mode, drag the spatial goal in a clear area. Confirm that the goal updates while held, sets heading from the drag and remains active on release. Check that the active path is shown when available and that the goal cancel control cancels it.
2. Check that the map starts closed. Select and deselect the robot, then open the map with the header button and repeat. Only the button should change map visibility. Check its yellow active state and white icon. With the menu attached to either wrist, verify that the supporting hand cannot poke or drag the map. Keep that wrist moving while pressing with the other hand and check for pauses. Detach the menu and verify two-hand zoom. Drag each resize handle past the maximum and reverse without releasing. The circle should immediately start shrinking. Pan or zoom, then close and reopen the map. Confirm that the viewport returns when the odometry reference is unchanged. Set a destination from the map and verify arrival or a reported failure. Test joystick drive separately and verify that releasing the joystick ends direct drive.

3. With the robot stationary, check that a brief peer interruption leaves the selected mode and goal intact. Interrupt the Go2 link for more than one second. Verify that motion stops, the selected mode persists and recovery accepts fresh commands without Resume or replaying a goal or prompt. Repeat after pressing Emergency Stop and verify that reconnection still requires Resume.

4. In Agent mode, grab the navigation circle during a turn. Verify that Agent remains selected and the turn retires before motion starts. Release to leave the goal active, then send a fresh prompt and verify the goal cancels and the prompt runs after recovery. Repeat with the robot sphere and confirm release ends direct drive and fresh Agent input becomes available.
5. Interrupt only the bulk socket while control is connected. Verify that bulk reconnects, an open map receives a full grid, and the selected mode and control session persist.

## Agent voice and stop checks

In Specs, skip setup or enable Debug with no agent connected. In Agent mode hold Your message, check that the input level follows your voice, then release and confirm capture ends. Verify that no audio is uploaded and Send stays disabled. This microphone check cannot recognize STOP.

1. Use an agent-enabled blueprint. For WebXR, grant microphone access over trusted HTTPS. Confirm that ARModule has the existing server-side `OPENAI_API_KEY` and outbound access to OpenAI for `gpt-live-transcribe` and `gpt-realtime-2.1-mini`.
2. In Agent mode with the robot deselected, hold the prompt field, say “What are you doing?”, and release. Confirm that the words appear as a draft and that the agent receives the prompt only after Send. Check the written reply and that the spoken reading matches it.
3. Select the robot and confirm that it listens with the menu closed. Verify that Agent listening appears below the Go2 or arm activity line. Pause for one second after a prompt and check that the agent receives it automatically. Verify Agent thinking and animated “Thinking…” for both submission paths, then Agent responding during reply playback. Interrupt a spoken reply and check that playback stops and the next prompt arrives exactly once. Check that the speaker does not trigger a new prompt on its own. Deselect the robot and verify that capture ends and the label returns to Agent idle. Switch to Manual and check that the Agent row disappears.
4. Send a short Go2 navigation prompt in a clear area. Check that the “Navigation started.” acknowledgement corresponds to the active native goal and that the same acknowledgement appears only once for the turn.
5. With the robot selected, interrupt the speech connection and check that listening retries automatically. Deny microphone access separately and verify that capture waits for manual retry after access is restored.
6. With the robot stationary and physical stop controls accessible, verify the on-screen Emergency Stop while the microphone is active. In a separate check on each headset, say “stop” while listening and verify the stopped state. Voice stopping depends on active capture, transcription and network connectivity. Use the physical control if the headset stop cannot be reached or confirmed.

## Manipulator · OpenYAM

Use a Linux host with a configured SocketCAN adapter. Confirm the selected interface is ready in the launcher and follow the [CAN and bench calibration instructions](../dimos-ar/dimos/ar/manipulation/README.md#runtime-and-setup). Secure the arm, clear its work envelope, and keep physical stop controls accessible. Start with short attended moves. Stop on abnormal tracking, stalls or rising temperature and follow the [arm protection guidance](../dimos-ar/dimos/ar/manipulation/README.md) before resuming.
