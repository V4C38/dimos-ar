<h1 align="center">Augmented Reality as an interface for robotics</h1>

<p align="center">
  <a href="https://github.com/V4C38/spectacles-dimensional-os"><img src="https://img.shields.io/badge/GitHub-repo-181717?style=flat-square&logo=github&logoColor=white" alt="GitHub"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/V4C38/spectacles-dimensional-os?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/V4C38/spectacles-dimensional-os/stargazers"><img src="https://img.shields.io/github/stars/V4C38/spectacles-dimensional-os?style=flat-square" alt="Stars"></a>
  <a href="https://github.com/V4C38/spectacles-dimensional-os/network/members"><img src="https://img.shields.io/github/forks/V4C38/spectacles-dimensional-os?style=flat-square" alt="Forks"></a>
  <a href="https://github.com/V4C38/spectacles-dimensional-os/graphs/contributors"><img src="https://img.shields.io/github/contributors/V4C38/spectacles-dimensional-os?style=flat-square" alt="Contributors"></a>
  <br>
  <img src="https://img.shields.io/badge/TypeScript-SPECS%20%7C%20WebXR-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/Python-ARModule-3776AB?style=flat-square&logo=python&logoColor=white" alt="Python">
</p>

<p align="center">
  Observe, direct and collaborate with robots through <b>Augmented Reality</b>.<br>
  Navigation, arm manipulation and live sensor data on <b>SPECS</b> and <b>WebXR</b>, built on <a href="https://github.com/dimensionalOS/dimos">Dimensional OS</a>.
</p>

<p align="center">
  <img src="assets/specs_dimos_hero.gif" alt="Directing a Unitree Go2 through the SPECS AR interface" width="800" />
</p>

<p align="center">
  <a href="#supported-hardware">Supported Hardware</a> •
  <a href="#capabilities">Capabilities</a> •
  <a href="#setup">Setup</a> •
  <a href="#localization-alignment">Localization</a> •
  <a href="#armodule">ARModule</a> •
  <a href="#clients">Clients</a> •
  <a href="#contributing">Contributing</a>
</p>

## Supported Hardware

<table>
  <tr>
    <td><b>Quadrupeds</b></td>
    <td><img src="https://raw.githubusercontent.com/dimensionalOS/dimos/main/assets/readme/tier-stable.svg" width="14" height="14" alt="stable">&nbsp;<a href="https://www.unitree.com/go2">Unitree&nbsp;Go2&nbsp;air&nbsp;/&nbsp;pro</a></td>
  </tr>
  <tr>
    <td><b>Arms</b></td>
    <td><img src="https://raw.githubusercontent.com/dimensionalOS/dimos/main/assets/readme/tier-stable.svg" width="14" height="14" alt="stable">&nbsp;<a href="https://shop.anvil.bot/products/openyam">OpenYAM</a></td>
  </tr>
  <tr>
    <td><b>Headsets</b></td>
    <td>
      <img src="https://raw.githubusercontent.com/dimensionalOS/dimos/main/assets/readme/tier-experimental.svg" width="14" height="14" alt="experimental">&nbsp;SPECS&nbsp;·
      <img src="https://raw.githubusercontent.com/dimensionalOS/dimos/main/assets/readme/tier-stable.svg" width="14" height="14" alt="stable">&nbsp;Meta&nbsp;Quest&nbsp;3&nbsp;·
      <img src="https://raw.githubusercontent.com/dimensionalOS/dimos/main/assets/readme/tier-beta.svg" width="14" height="14" alt="beta">&nbsp;Meta&nbsp;Quest&nbsp;3S&nbsp;·
      <img src="https://raw.githubusercontent.com/dimensionalOS/dimos/main/assets/readme/tier-stable.svg" width="14" height="14" alt="stable">&nbsp;Specs&nbsp;24
    </td>
  </tr>
</table>

<table>
  <tr>
    <td><b>Host&nbsp;OS</b></td>
    <td>
      <img src="https://raw.githubusercontent.com/dimensionalOS/dimos/main/assets/readme/tier-stable.svg" width="14" height="14" alt="stable">&nbsp;macOS&nbsp;26&nbsp;(Apple&nbsp;Silicon)&nbsp;·
      <img src="https://raw.githubusercontent.com/dimensionalOS/dimos/main/assets/readme/tier-stable.svg" width="14" height="14" alt="stable">&nbsp;Ubuntu&nbsp;24.04
    </td>
  </tr>
</table>

<sub>
  <img src="https://raw.githubusercontent.com/dimensionalOS/dimos/main/assets/readme/tier-stable.svg" width="10" height="10" alt="stable"> stable &nbsp;
  <img src="https://raw.githubusercontent.com/dimensionalOS/dimos/main/assets/readme/tier-beta.svg" width="10" height="10" alt="beta"> beta &nbsp;
  <img src="https://raw.githubusercontent.com/dimensionalOS/dimos/main/assets/readme/tier-experimental.svg" width="10" height="10" alt="experimental"> experimental
</sub>

<br>
<br>

<details>
<summary><strong>Requirements</strong></summary>

<br>

Install Git, Git LFS, Python 3.12 and Node 22. Install Git LFS before cloning so the checkout can hydrate the Lens packages, demo media and printable markers.

```sh
git lfs install
git clone https://github.com/V4C38/spectacles-dimensional-os.git specs-dimensional-os
cd specs-dimensional-os
git lfs pull
```

</details>

## Capabilities

A **capability** is a function the running stack exposes. ARModule reports the set when a client connects, and the client shows only the controls that are available.

<p align="center">
  <img src="assets/specs_dimos_arwalk.gif" alt="OpenYAM arm control and motion preview in dimOS AR" width="800" />
</p>

| Capability | Description | Quadruped | Arm |
| --- | --- | :---: | :---: |
| **Localization** | Aligns headset and robot in one shared space | ✓ | ✓ |
| **Navigation** | Drag a live goal, set a destination on the map, or drive with the joystick | ✓ | |
| **Manipulation** | Move the arm target, preview IK, execute checked plans, gripper | | ✓ |
| **LiDAR** | Live LiDAR in the room | ✓ | |
| **Agentic I/O** | Talk to the agent, hear and read its replies, see its actions in space | ✓ | |
| **Emergency Stop** | Request a robot stop from the headset when available | ✓ | ✓ |

You switch between **Manual** (spatial controls) and **Agent** mode in the main menu. In Agent mode, grabbing the Go2 navigation circle or robot sphere interrupts the turn and temporarily hands you navigation control while Agent mode stays selected.

In Agent mode, deselect the robot to hold the prompt field and dictate a draft. Release, review the text, and send it explicitly. Select the robot to listen continuously and submit spoken prompts automatically after one second of silence. Ask a question such as “What are you doing?” or describe a destination or task supported by the active blueprint. The Agent menu shows animated “Thinking…” while you wait for a reply. In Agent mode, a separate line on the Go2 or arm marker shows Agent idle, Agent listening, Agent thinking, or Agent responding. Robot activity remains Idle, Planning, Executing, or Stopped.

For a named destination, position Go2 at a safe stopping point and say “Tag the robot’s current location as Front Door.” After confirmation, say “Navigate to the tagged location Front Door.” Tags use the current session’s odometry. Recreate them after restarting the agent.

Both clients can request Emergency Stop when active transcription recognizes the word “stop.” This depends on microphone capture, the network, transcription and the robot connection. Use the on-screen Emergency Stop when available and keep the physical stop controls accessible. See the [client controls](docs/clients.md#navigation-and-agent-controls) and [physical checks](docs/physical-testing.md#agent-voice-and-stop-checks).

<details>
<summary><strong>Provided Blueprints</strong></summary>

<br>

An AR blueprint combines robot control and planning with ARModule.

Run an AR blueprint with `dimos run dimos-ar.<name>`, or pick it in the launcher.

| Blueprint | Robot | What it runs |
| --- | --- | --- |
| `unitree-go2-ar` | Unitree Go2 | Navigation, LiDAR and localization |
| `unitree-go2-ar-agentic` | Unitree Go2 | Same, plus the LLM agent |
| `openyam-ar-teleop` | OpenYAM | Direct following, motion planning, execution and gripper control |

</details>

## Setup

<details>
<summary><strong>Via launcher (recommended)</strong></summary>

<br>

The launcher is a browser app for setting up dimOS and running a robot with AR controls. A **blueprint** is a preset for what to run, such as Go2 navigation or OpenYAM arm control.

<p align="center">
  <img src="assets/launcher.png" alt="dimOS launcher ready to start the Unitree Go2 AR example recording, with the complete setup and Run blueprint controls visible" width="800" />
</p>

On macOS, double-click [`Start Launcher.command`](launcher/Start%20Launcher.command). You can also run this from the repository folder.

```sh
./launcher/scripts/start-launcher.sh
```

1. Open [the launcher](http://127.0.0.1:8790). Under **dimOS install**, choose **Download from GitHub** and click **Install**, or select your existing dimOS folder.
2. Under **dimOS setup**, pick a blueprint. Under **Robot source**, select your device. For `unitree-go2-map`, skip steps 3 and 4. Choose **Save map to** under **LiDAR map settings**, run the blueprint with a live Go2, then stop it to finish saving.
3. For a live robot, open **Localization** and choose how the headset should align with the robot. Use a **printed AprilTag on the robot**, a previously scanned room with VPS, or both. See the [localization guide](#localization-alignment). If you chose the agent blueprint, configure the OpenAI API key under **Agent**. Specs and WebXR dictation and AI reply audio share that server-side `OPENAI_API_KEY` and require server network access to OpenAI. Dictation uses `gpt-live-transcribe` and AI reply audio uses `gpt-realtime-2.1-mini`.
4. Click **Run blueprint**. On a headset connected to the same network, open the displayed **WebXR URL** or enter the host IP and PIN in the Specs Lens.

> ⓘ **Try it without a robot.** Select **Simulated Hardware** under **Robot source** to play the Go2 demo or select an OpenYAM `.db` recording. For the OpenYAM simulator, use the [mock commands](dimos-ar/dimos/ar/manipulation/README.md#runtime-and-setup).

</details>

<details>
<summary><strong>Via command line</strong></summary>

<br>

From the repository folder, run `./launcher/scripts/setup.sh` to install dimOS and the AR extension, or to set up an existing dimOS installation. Then run `./launcher/scripts/start.sh` and choose a blueprint from the menu.

To start a Go2 directly, connect it to the same network as the dimOS computer and replace the example IP with your robot's address.

```sh
./launcher/scripts/start.sh --blueprint unitree_go2_ar --robot-ip 192.168.1.10
```

Use `--robot-ip simulated` to play the Go2 example recording without a robot. For OpenYAM, add `--manipulation` when running setup. **A physical OpenYAM needs a Linux computer** with [SocketCAN configured](dimos-ar/dimos/ar/manipulation/README.md#runtime-and-setup). To run the agent blueprint from the terminal, set `OPENAI_API_KEY` first.

</details>

## Localization (Alignment)

Headset tracking, robot odometry and arm kinematics use different coordinate systems. **Localization** aligns them in one shared **map** frame, so robot poses, routes and LiDAR line up with the real room, and goals you place land where you see them.

A **frame** is a coordinate system with an origin and axes. The **body frame** moves with the robot. **Odometry** estimates how the robot has moved since it started tracking, and **odom** is the frame it uses for that estimate. The **map frame** is the shared reference for positions in the room.

<p align="center">
  <img src="assets/localization_concept.svg" alt="Two headset tracking frames, robot odometry frame and robot body frame aligned with the shared map" width="800" />
  <br />
  <sub>Shared map, robot odometry frame and headset tracking frame.</sub>
</p>

<p align="center">
  <img src="assets/localization_exchange.svg" alt="ARModule aligns the headset tracking frame and robot odometry frame with the shared map, using headset and dimOS observations." width="800" />
  <br />
  <sub>ARModule localizes headset and robot; dimOS executes.</sub>
</p>

> ⓘ **Policy.** AprilTag and VPS can work together. Tag localization succeeds without VPS; later VPS registration can adopt the scanned map once.

<details>
<summary><strong>Fiducial marker on the robot</strong></summary>

<br>

<p align="center">
  <img src="assets/localization_fiducial.svg" alt="AprilTag alignment for a mobile robot and a fixed arm, including the arm base and end-effector frames" width="1000" />
  <br />
  <sub>AprilTag alignment: mobile robot and fixed arm.</sub>
</p>

The shared map initially matches odom. **A tag fixed to the robot aligns the headset tracking frame** with that map. A mobile robot’s body frame moves within odom; a stationary arm has a fixed `base` frame and a moving `gripper_tip` frame, computed from joint feedback.

Configure `marker_id`, `size_m` (black-square edge) and the marker’s `position` / `orientation` relative to the robot base. Prints are in [`assets/markers/`](assets/markers/).

Set them in the launcher, or as `armodule.fiducial_marker_mounts` in `~/.config/dimos/config`. Go2 defaults to marker 0 with a 56 mm black-square edge (70 mm full print). OpenYAM’s CLI blueprint requires an explicit localization provider and marker mount; the launcher supplies its preset.

<p align="center">
  <img src="assets/specs_dimos_go2tagmount.jpg" alt="Default fiducial marker mount on Unitree Go2" width="400" />
  <br />
  <sub>Default Go2 marker mount.</sub>
</p>

</details>

<details>
<summary><strong>VPS (Visual Positioning System)</strong></summary>

<br>

<p align="center">
  <img src="assets/localization_vps.svg" alt="Headset and robot camera localizing against the same scanned VPS map" width="800" />
  <br />
  <sub>Headset and robot align with map (VPS).</sub>
</p>

**VPS registers camera observations against a scanned visual map**. Its first connected registration can adopt that map as the shared reference; existing content stays in place physically. Later fixes update alignment beneath that reference.

To record a Go2 LiDAR map from the launcher, select **unitree-go2-map**, open **LiDAR map settings**, and choose a **Save map to** path. Start with a live Go2, drive it through the area, then stop the blueprint to finish saving the `.map.db` file. An existing map at that path is extended. Agent and AR controls are unavailable during recording.

For a saved dimOS LiDAR map on Go2, set **dimOS saved map** under Localization. Enter a dimOS keyframe map name or browse to a `.map.db` file. Enable Fiducial marker or VPS for headset localization. The launcher configures `armodule.localization.native_map_file` and `pgovoxelmapper.map_file` together. Set both when using the CLI. For a legacy `.pc2.lcm` point cloud, record a keyframe map with the native `unitree-go2-map` blueprint or clear **dimOS saved map** to start with live mapping. dimOS registers odometry in the saved map and ARModule connects that reference to the shared map. LiDAR and VPS maps have separate origins until registered.

For live Go2 runs with a saved map, the launcher defaults to 15,000 recent LiDAR points before attempting a global match. An explicit `pgovoxelmapper.reloc_min_points` takes precedence. dimOS checks local matches as the robot moves and keeps its native global recheck interval after settling.

| Provider | Status |
| --- | --- |
| [MultiSet](https://www.multiset.ai) | <img src="https://raw.githubusercontent.com/dimensionalOS/dimos/main/assets/readme/tier-stable.svg" width="12" height="12" alt="stable"> stable |

MultiSet takes a **client ID**, **client secret** and **map code**.

Set them in the launcher, or export `MULTISET_CLIENT_ID` and `MULTISET_CLIENT_SECRET` and add `{"type":"vps","map_code":"…"}` to `armodule.localization.providers` in `~/.config/dimos/config`.

</details>

## ARModule

A dimOS **module** is a component that does one job, such as reading a camera or planning a route. Modules exchange typed messages through input and output streams, and a **blueprint** connects those streams into a working robot application. [dimOS modules guide](https://github.com/dimensionalOS/dimos/blob/main/docs/usage/modules.md)

**ARModule** is an add-on module that connects a dimOS blueprint to the SPECS and WebXR clients. It sends robot poses, sensor data, and planned paths to the headset, and passes actions such as navigation goals and arm targets back to dimOS.

```mermaid
flowchart LR
  Robot["Robot"] <--> dimOS["dimOS<br>hardware · sensors · planning · execution"]
  dimOS <--> ARModule["ARModule<br>localization · sessions · interaction authority"]
  ARModule <-->|"WebSocket control + bulk"| Core["ClientCore"]
  Core <--> WebXR["WebXR"]
  Core <--> Specs["SPECS"]
```

In the graph, dimOS handles hardware, planning, and execution. ARModule **aligns the headset and robot in a shared map** so paths, points, and targets appear in the right place. It also manages client connections and coordinates control when several people connect to the same robot.

> ⓘ **One robot per ARModule.** Multiple headsets can connect to the same ARModule instance, which serves one robot on port **8787**.

<details>
<summary><strong>Package layout and protocol</strong></summary>

<br>

The package lives in [`dimos-ar/dimos/ar/`](dimos-ar/dimos/ar/). After the module surface, folders follow the capability order above.

| Package | Responsibility |
| --- | --- |
| [`module.py`](dimos-ar/dimos/ar/module.py) | dimOS composition and In/Out surface |
| `websocket/` | Client sessions, control and bulk transport |
| `replication/` | Shared state across clients and who holds editing control |
| `localization/` | Shared-map alignment: AprilTag, VPS and native-map registration |
| `navigation/` | Live goals, active paths, joystick |
| `manipulation/` | Arm planning and execution |
| `sensors/` | LiDAR and sensor presentation |
| `robot/` | Robot state, agent mode, Emergency Stop |

The protocol uses two WebSocket lanes: **control** for state, editing control and commands, and **bulk** for LiDAR, navigation maps, images, models, trajectories and two-way audio. The map streams only while a client has it open. After the client acknowledges a grid, pose and route updates can reuse it. Bulk can reconnect independently while the control session stays live.

</details>

## Clients

ARModule uses this protocol to communicate with its clients. The SPECS and WebXR clients implement it and provide the interface and interactions for controlling robots in AR.

### ClientCore

[ClientCore](clients/core/src/) is the shared TypeScript layer: protocol, sessions, localization, navigation and manipulation. WebXR imports its source directly; SPECS uses the exported `DimOSARClient.lspkg`. Each client adds only its own input and rendering.

> ⓘ **Colocated Multiplayer.** Several clients can be connected at the same time, including a mix of SPECS and WebXR. They share goals, routes and arm targets in the shared map frame.

<details>
<summary><strong>SPECS</strong></summary>

<br>

SPECS is a **native Specs Lens written in TypeScript** as a Lens Studio project. It uses [ClientCore](clients/core/src/) for communication with ARModule and shared robot controls. The Spectacles Interaction Kit (SIK) handles hand input, and the Spectacles UI Kit supplies the panels and controls.

> ⓘ **Rendering on Specs.** The Lens has lower visual fidelity than WebXR and displays up to 1,000 LiDAR points. Lower the point limit in **Capabilities** to reduce rendering load.

<p align="center">
  <img src="assets/specs_golden_menu.png" alt="SPECS main menu in Agent mode" width="48%" />
  <img src="assets/specs_golden_nav.png" alt="SPECS arm planning preview with the OpenYAM robot" width="48%" />
</p>

After fetching the project files with Git LFS, open the [Lens Studio project](clients/specs/specs-dimos-ar.esproj) in **Lens Studio 5.15.4**. Send the Lens to your Specs, then connect using the host IP and PIN shown in the launcher.

</details>

<details>
<summary><strong>WebXR</strong></summary>

<br>

WebXR is the browser client for **Meta Quest 3 and Quest 3S**. It uses Three.js for 3D rendering, XR Blocks for spatial input and UI, and ClientCore for shared robot controls. You can use **hand tracking or Touch controllers** to operate the panels, place robot goals, and interact with the map. The Quest headsets have more rendering headroom than Specs, so this client can draw denser LiDAR and more detailed overlays. [XR Blocks](https://github.com/google/xrblocks) · [ClientCore](clients/core/src/)

> ⓘ **Adding a headset.** For a headset with compatible WebXR and camera access, add a profile with measured camera intrinsics so ARModule can localize from its camera images. [Headset calibration guide](clients/webxr/CALIBRATION.md)

<p align="center">
  <img src="assets/webxr_golden_menu.png" alt="WebXR main menu and map with a Quest controller" width="48%" />
  <img src="assets/webxr_golden_nav.png" alt="WebXR navigation path and goal with LiDAR around the Go2" width="48%" />
</p>

Start a blueprint in the launcher, then open its **WebXR URL** in the Quest browser and follow the setup prompts. For local development, run the web client and ARModule on the same computer. [WebXR setup guide](clients/webxr/README.md)

</details>

## Contributing

Contributions, robot integrations and bug reports are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md).

<details>
<summary><strong>Development</strong></summary>

<br>

Run the full gate once per change set ([policy](AGENTS.md#commit--pull-request-guidelines)):

```sh
./launcher/scripts/run-ci.sh
```

Protocol changes update `PROTOCOL.md`, `websocket/protocol.py` and ClientCore's `protocol.ts` together. Test output goes to the ignored `Review Data/` folder; the latest golden videos are `Review Data/webxr_golden-path.mp4` and `Review Data/specs_golden-path.mp4`.

PRs should explain behavior changes, report validation, and include captures for visual changes.

</details>

<br>

MIT License, see [LICENSE](LICENSE).
