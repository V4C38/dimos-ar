import { expect, test } from "@playwright/test";
import { moveInput, setSelection } from "./fixtures/Input";
import { bootstrap } from "./fixtures/Runtime";

for (const mode of ["controller", "hand"] as const) {
  test(`the ${mode} grabs through the bounds, drives laterally and stops`, async ({ page }) => {
    const runtime = await bootstrap(page, mode);
    try {
      await runtime.localized();
      await page.evaluate(() => {
        const w = window as any;
        const app = w.xb.core.scene.children.find((o: any) => o.client?.manipulation);
        const sphere = app.client.robot.markerCollider;
        const p = sphere.getWorldPosition(sphere.position.clone());
        const input = w.questDevice.primaryInputMode === "controller" ? w.questDevice.controllers.right : w.questDevice.hands.right;
        input.position.set(p.x, p.y, p.z + 0.8);
        input.quaternion.set(0, 0, 0, 1);
      });
      const read = () => page.evaluate(() => {
        const w = window as any;
        const client = w.xb.core.scene.children.find((o: any) => o.client?.manipulation).client;
        return { scale: client.robot.markerCollider.scale.x, selected: client.isRobotSelected(),
          active: client.joystick.sphereActive, owner: client.session.collaboration.raw().authority?.source_id };
      });
      await expect.poll(async () => (await read()).scale).toBeCloseTo(1.2);
      await setSelection(page, 1);
      await expect.poll(async () => (await read()).owner).toBe("robot-indicator");
      const samples = () => runtime.commands.filter(c => c.type === "nav_joystick_request");
      expect(samples()).toHaveLength(0);
      await moveInput(page, [0.25, 0, 0], 350);
      await expect.poll(() => samples().some(c => c.linear[1] < -0.11)).toBe(true);
      expect(await read()).toMatchObject({ active: true, selected: false });
      if (mode === "hand") {
        await page.evaluate(() => {
          const w = window as any;
          w.xb.core.scene.children.find((o: any) => o.client?.manipulation).client.emergencyStop();
        });
        await expect.poll(() => runtime.commands.some(c => c.type === "estop_request")).toBe(true);
      } else await setSelection(page, 0);
      await expect.poll(() => runtime.joystickStops).toBe(1);
      await expect.poll(async () => (await read()).scale).toBeCloseTo(1);
      expect((await read()).active).toBe(false);
    } finally {
      await runtime.close();
    }
  });
}
