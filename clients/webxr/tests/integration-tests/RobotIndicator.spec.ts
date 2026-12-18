import { expect, test } from "@playwright/test";
import { moveInput, setSelection } from "./fixtures/Input";
import { bootstrap } from "./fixtures/Runtime";

for (const [mode, agentTakeover] of [["controller", false], ["hand", false], ["hand", true]] as const) {
  const title = agentTakeover ? "the hand takes over in Agent mode, drives laterally and stops" :
    `the ${mode} grabs through the bounds, drives laterally and stops`;
  test(title, async ({ page }) => {
    const runtime = await bootstrap(page, mode, { liveRobot: true });
    try {
      await runtime.localized();
      const firstCommand = runtime.commands.length;
      if (agentTakeover) {
        await page.evaluate(() => {
          const app = (window as any).xb.core.scene.children.find((o: any) => o.client?.manipulation);
          app.client.session.collaboration.setMode("agent");
        });
        await expect.poll(() => page.evaluate(() => {
          const app = (window as any).xb.core.scene.children.find((o: any) => o.client?.manipulation);
          return app.client.ui.operatingMode;
        })).toBe("agent");
      }
      await page.evaluate(agentTakeover => {
        const w = window as any;
        const app = w.xb.core.scene.children.find((o: any) => o.client?.manipulation);
        if (agentTakeover) app.client.setRobotSelected(true);
        const sphere = app.client.robot.markerCollider;
        const p = sphere.getWorldPosition(sphere.position.clone());
        const input = w.questDevice.primaryInputMode === "controller" ? w.questDevice.controllers.right : w.questDevice.hands.right;
        input.position.set(p.x, p.y, p.z + 0.8);
        input.quaternion.set(0, 0, 0, 1);
      }, agentTakeover);
      const read = () => page.evaluate(() => {
        const w = window as any;
        const client = w.xb.core.scene.children.find((o: any) => o.client?.manipulation).client;
        return { scale: client.robot.markerCollider.scale.x, selected: client.isRobotSelected(),
          active: client.joystick.sphereActive, operatingMode: client.ui.operatingMode, owner: client.session.collaboration.raw().authority?.source_id };
      });
      await expect.poll(async () => (await read()).scale).toBeCloseTo(1.2);
      await setSelection(page, 1);
      await expect.poll(async () => (await read()).owner).toBe("robot-indicator");
      const samples = () => runtime.commands.filter(c => c.type === "nav_joystick_request");
      expect(samples()).toHaveLength(0);
      await moveInput(page, [0.25, 0, 0], 350);
      if (!agentTakeover) {
        expect((await read()).active).toBe(true);
        expect(samples()).toHaveLength(0);
        runtime.confirmNavigationStop();
      }
      await expect.poll(() => samples().some(c => c.linear[1] < -0.11)).toBe(true);
      expect(await read()).toMatchObject({ active: true, selected: agentTakeover });
      expect(runtime.commands).toContainEqual(expect.objectContaining({ type: "interaction_request",
        action: agentTakeover ? "takeover" : "acquire", kind: "joystick", source_id: "robot-indicator" }));
      if (mode === "hand" && !agentTakeover) {
        await page.evaluate(() => {
          const w = window as any;
          w.xb.core.scene.children.find((o: any) => o.client?.manipulation).client.emergencyStop();
        });
        await expect.poll(() => runtime.commands.some(c => c.type === "estop_request")).toBe(true);
      } else await setSelection(page, 0);
      await expect.poll(() => runtime.joystickStops).toBe(1);
      await expect.poll(async () => (await read()).scale).toBeCloseTo(1);
      expect(await read()).toMatchObject({ active: false, selected: agentTakeover,
        operatingMode: agentTakeover ? "agent" : "manual" });
      if (agentTakeover) expect(runtime.commands.slice(firstCommand).filter(c => c.action === "mode").map(c => c.mode)).toEqual(["agent"]);
    } finally {
      await runtime.close();
    }
  });
}

test("the robot sphere reveals Re-localize and opens the camera setup without grabbing the joystick", async ({ page }) => {
  const runtime = await bootstrap(page, "controller");
  try {
    await runtime.localized();
    const aim = (target: "sphere" | "button" | "away") => page.evaluate(target => {
      const w = window as any;
      const app = w.xb.core.scene.children.find((o: any) => o.client?.manipulation);
      const robot = app.client.robot;
      const object = target === "button" ? robot.relocalizeTarget : robot.markerCollider;
      const point = object.getWorldPosition(object.position.clone());
      w.questDevice.controllers.right.position.set(point.x + (target === "away" ? 1 : 0), point.y, point.z + 0.8);
      w.questDevice.controllers.right.quaternion.set(0, 0, 0, 1);
    }, target);
    const visible = () => page.evaluate(() => {
      const w = window as any;
      return w.xb.core.scene.children.find((o: any) => o.client?.manipulation).client.robot.relocalizeVisible;
    });

    await aim("sphere");
    await expect.poll(visible).toBe(true);
    await aim("away");
    await expect.poll(visible).toBe(false);
    await aim("sphere");
    await expect.poll(visible).toBe(true);
    await aim("button");
    const aimedAtButton = () => page.evaluate(() => {
      const w = window as any;
      const app = w.xb.core.scene.children.find((o: any) => o.client?.manipulation);
      const pointer = w.xb.core.input.controllers.find((o: any) => o.inputSource?.handedness === "right");
      return !!pointer && app.interaction.hit(pointer)?.object === app.client.robot.relocalizeTarget;
    });
    await expect.poll(aimedAtButton).toBe(true);
    await setSelection(page, 1);
    await setSelection(page, 0);
    await expect.poll(() => page.evaluate(() => {
      const w = window as any;
      const app = w.xb.core.scene.children.find((o: any) => o.client?.manipulation);
      const snap = app.client.ui.snapshot();
      return { step: snap.wizardStep, completed: snap.setupCompleted, sphereActive: app.client.joystick.sphereActive };
    })).toEqual({ step: "localization", completed: false, sphereActive: false });
    expect(runtime.commands.some(c => c.kind === "joystick" || c.type === "nav_joystick_request")).toBe(false);
  } finally {
    await runtime.close();
  }
});
