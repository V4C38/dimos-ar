# Physical testing

Use the launcher and choose **Device** for an attended run. Put the host and headset on the same reachable network. Open the launcher WebXR URL and follow the [headset certificate instructions](../clients/webxr/README.md), or connect the Lens using the host IP and PIN. Check marker mounting and localization before judging alignment. For a software smoke test, choose the built-in Go2 example recording or the OpenYAM simulator in the [launcher](../README.md#setup). OpenYAM recording playback requires a selected recording file.

## Mobile robot · Go2

Put the Go2 on the same network and select its reachable IP in the launcher. Disconnect the Unitree app and other competing WebRTC clients before starting dimOS. If the robot reports a busy connection, check for another running client. Use a clear area, check alignment while stationary, and keep the robot's physical controls accessible during motion.

### Go2 localization acceptance

1. In WebXR, enable `?diagnostics=1` and record the Go2, ARModule, and headset timelines. Exercise short pose interruptions, a system overlay, headset removal and return, and Go2 reconnect. Verify that only an unrecoverable tracking-reference change opens the headset review.
2. Repeat a surveyed 2 m straight leg, its return leg, and a turn with the shipped 1.25× movement factor. Record the robot base and marker at each stationary stop. Compare the raw odometry, marker estimate, and accepted localization at common timestamps. Measure moving lag separately. Confirm that each accepted fix replaces the pose at capture time and that the next odometry segment starts there.
3. Exercise tag-only, VPS-only, and mixed configurations. In mixed mode, move past the correction threshold with the robot tag out of view and verify that the configured robot-camera VPS attempt occurs in the background. Check that the native route and navigation inputs remain usable.
4. For absolute VPS accuracy, register the surveyed site to the MultiSet map once using fixed landmarks. Sample held-out positions and headings for both the robot and headset cameras. Record calibration, capture time, provider and rejection outcomes, pose and heading error, and capture-to-result latency. Report median and 95th-percentile errors and count misses separately.

## Manipulator · OpenYAM

Use a Linux host with a configured SocketCAN adapter. Confirm the selected interface is ready in the launcher and follow the [CAN and bench calibration instructions](../dimos-ar/dimos/ar/manipulation/README.md#runtime-and-setup). Secure the arm, clear its work envelope, and keep physical stop controls accessible. Start with short attended moves. Stop on abnormal tracking, stalls or rising temperature and follow the [arm protection guidance](../dimos-ar/dimos/ar/manipulation/README.md) before resuming.
