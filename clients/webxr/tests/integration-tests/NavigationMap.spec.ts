import { expect, test, type Page } from "@playwright/test";
import { activateRuntimeButton, moveInput, pointIndexAtButton, setSelection, summonMenu, tapSelection } from "./fixtures/Input";
import { bootstrap, snapshot } from "./fixtures/Runtime";

async function openMap(page: Page, selectRobot = true) {
  await page.evaluate(() => {
    const w = window as any;
    const app = w.xb.core.scene.children.find((object: any) => object.client?.manipulation);
    const session = app.session as XRSession;
    const dispatch = session.dispatchEvent.bind(session);
    session.dispatchEvent = (event: Event) => {
      // iWER 2.6 emits select before selectstart on press. Real XR emits
      // select immediately before selectend on successful completion.
      if (event.type === "select") return true;
      if (event.type === "selectend" && !w.cancelMapSelection) {
        const { frame, inputSource } = event as XRInputSourceEvent;
        dispatch(new w.IWER.XRInputSourceEvent("select", { frame, inputSource }));
      }
      w.cancelMapSelection = false;
      return dispatch(event);
    };
    app.client.ui.nextSetup();
    app.client.ui.nextSetup();
    app.client.ui.menuOpen = true;
  });
  await expect.poll(() => snapshot(page).then(s => s.setupCompleted && !s.setupCelebrating)).toBe(true);
  expect(await mapVisible(page)).toBe(false);
  await activateRuntimeButton(page, "Navigation map");
  await expect.poll(() => mapVisible(page)).toBe(true);
  if (selectRobot) await setRobotSelected(page, true);
}

function mapVisible(page: Page) {
  return page.evaluate(() => (window as any).xb.core.scene.getObjectByName("Go2 navigation map")?.visible === true);
}

function setRobotSelected(page: Page, selected: boolean) {
  return page.evaluate(value => {
    const w = window as any;
    const app = w.xb.core.scene.children.find((object: any) => object.client?.manipulation);
    app.client.setRobotSelected(value);
  }, selected);
}

test("opens an empty map without requesting a missing map feed", async ({ page }) => {
  const runtime = await bootstrap(page, "controller");
  await openMap(page, false);
  await expect.poll(() => page.evaluate(() => {
    const scene = (window as any).xb.core.scene;
    const map = scene.children.find((node: any) => node.client?.manipulation).inputController.map;
    return [map.scaleLabel.text, map.sphere.visible, map.target.visible];
  })).toEqual(["", false, false]);
  await activateRuntimeButton(page, "Navigation map");
  await expect.poll(() => mapVisible(page)).toBe(false);
  expect(runtime.commands.some(command => command.type === "navigation_map_request" || command.map_target)).toBe(false);
  await runtime.close();
});

test("the header toggles map subscription independently of robot selection", async ({ page }) => {
  const runtime = await bootstrap(page, "controller", { navigationMap: "live" });
  await openMap(page, false);
  expect((await snapshot(page)).robotSelected).toBe(false);
  await activateRuntimeButton(page, "Navigation map");
  await expect.poll(() => mapVisible(page)).toBe(false);
  await expect.poll(() => runtime.commands.some(command =>
    command.type === "navigation_map_request" && command.enabled === false)).toBe(true);

  await setRobotSelected(page, true);
  await expect.poll(() => snapshot(page).then(value => value.robotSelected)).toBe(true);
  expect(await mapVisible(page)).toBe(false);
  await activateRuntimeButton(page, "Navigation map");
  await expect.poll(() => mapVisible(page)).toBe(true);
  await setRobotSelected(page, false);
  await expect.poll(() => snapshot(page).then(value => value.robotSelected)).toBe(false);
  expect(await mapVisible(page)).toBe(true);
  await runtime.close();
});

async function aimAtMap(page: Page, target: string) {
  await page.evaluate((target) => {
    const w = window as any;
    const object = w.xb.core.scene.getObjectByName(target);
    const point = object.position.clone().set(target === "Navigation map face" ? -0.65 : 0, 0, 0);
    if (target === "Navigation map resize right") {
      object.geometry.computeBoundingBox();
      point.y = object.geometry.boundingBox.min.y + .003;
    }
    object.localToWorld(point);
    const origin = point.clone().add(point.clone().set(0, 0.34, 0.08));
    const direction = point.clone().sub(origin).normalize();
    const rotation = object.quaternion.clone().setFromUnitVectors(point.clone().set(0, 0, -1), direction);
    const controller = w.questDevice.primaryInputMode === "hand"
      ? w.questDevice.hands.right : w.questDevice.controllers.right;
    controller.position.set(origin.x, origin.y, origin.z);
    controller.quaternion.set(rotation.x, rotation.y, rotation.z, rotation.w);
  }, target);
  await expect.poll(() => page.evaluate(() => {
    const w = window as any;
    const app = w.xb.core.scene.children.find((object: any) => object.client?.manipulation);
    const pointer = w.xb.core.input.controllers.find((controller: any) => controller.inputSource?.handedness === "right");
    return pointer && app.interaction.hit(pointer)?.object.name;
  })).toBe(target);
}

for (const mode of ["controller", "hand"] as const) {
  test(`navigation map separates sphere recenter from goal taps with ${mode}`, async ({ page }) => {
    const runtime = await bootstrap(page, mode, { navigationMap: "live" });
    await openMap(page);
    const goals = () => runtime.commands.filter(command => command.map_target);
    await aimAtMap(page, "Navigation map robot sphere");
    await setSelection(page, 1);
    await setSelection(page, 0);
    expect(goals()).toHaveLength(0);

    await aimAtMap(page, "Navigation map face");
    await setSelection(page, 1);
    await page.evaluate(() => { (window as any).cancelMapSelection = true; });
    await setSelection(page, 0);
    expect(goals()).toHaveLength(0);

    await tapSelection(page);
    await expect.poll(goals).toHaveLength(1);
    const target = goals()[0].map_target.position as [number, number];
    expect(target[0]).toBeLessThan(0);
    await expect.poll(() => page.evaluate(() => {
      const w = window as any;
      const app = w.xb.core.scene.children.find((object: any) => object.client?.manipulation);
      const view = app.client.session.view();
      return { mapTarget: view.navigationMap?.target, mapRoute: view.navigationMap?.route.length,
        worldTarget: view.nav_goal?.pose?.slice(0, 2) };
    })).toEqual({ mapTarget: [...target, 0], mapRoute: 1, worldTarget: target });
    await runtime.close();
  });
}

test("drags a map goal while the other wrist moves the attached menu", async ({ page }) => {
  const runtime = await bootstrap(page, "hand", { navigationMap: "live" });
  await openMap(page);
  const anchor = (action: "close" | "move" | "read") => page.evaluate(async action => {
    const w = window as any;
    const app = w.xb.core.scene.children.find((object: any) => object.client?.manipulation);
    if (action === "close") app.client.ui.menuOpen = false;
    if (action === "move") {
      const hand = w.questDevice.hands.left;
      hand.position.y += 0.015;
    }
    await new Promise<void>(resolve => app.session.requestAnimationFrame(() =>
      app.session.requestAnimationFrame(() => resolve())));
    const panel = app.mainMenu.panel;
    return { hand: app.inputController.panels.menuAnchor.source?.handedness ?? null,
      captured: app.inputController.map.capturing,
      position: panel.position.toArray(), rotation: panel.quaternion.toArray() };
  }, action);
  await anchor("close");
  await summonMenu(page);
  expect((await anchor("read")).hand).toBe("left");
  await page.waitForTimeout(250);
  await aimAtMap(page, "Navigation map robot sphere");
  await setSelection(page, 1);
  // This is a held interaction: use a drag, which remains valid regardless of
  // how long the frame-synchronized anchor checks take on software rendering.
  await moveInput(page, [-0.025, 0, 0], 150);
  const held = await anchor("read");
  expect(held.captured).toBe(true);
  const firstMove = await anchor("move");
  expect(firstMove.captured).toBe(true);
  expect(firstMove.position[1]).toBeGreaterThan(held.position[1]);
  const secondMove = await anchor("move");
  expect(secondMove.captured).toBe(true);
  expect(secondMove.position[1]).toBeGreaterThan(firstMove.position[1]);
  await setSelection(page, 0);
  await expect.poll(() => runtime.commands.filter(command => command.map_target)).toHaveLength(1);
  expect((await anchor("read")).hand).toBe("left");
  await runtime.close();
});

test("finger pokes toggle the compass and follow pin without placing a goal", async ({ page }) => {
  const runtime = await bootstrap(page, "hand", { navigationMap: "live" });
  await openMap(page);
  const controlState = () => page.evaluate(() => {
    const w = window as any;
    const map = w.xb.core.scene.children.find((object: any) => object.client?.manipulation).inputController.map;
    return { compass: map.gesture.compassEnabled, follow: map.viewport.followingRobot };
  });
  expect(await controlState()).toEqual({ compass: true, follow: true });
  for (const [label, expected] of [
    ["Compass orientation", { compass: false, follow: true }],
    ["Follow robot", { compass: false, follow: false }],
  ] as const) {
    for (const distance of [0.05, 0.02, 0.005, 0.04]) {
      await pointIndexAtButton(page, label, distance, true);
    }
    expect(await controlState()).toEqual(expected);
  }
  expect(runtime.commands.some(command => command.map_target)).toBe(false);
  await runtime.close();
});

test("map-only replay subscribes while navigation motion stays unavailable", async ({ page }) => {
  const runtime = await bootstrap(page, "controller", { navigationMap: "recording" });
  await openMap(page);
  await expect.poll(() => runtime.commands.some(command =>
    command.type === "navigation_map_request" && command.enabled)).toBe(true);
  const flags = await page.evaluate(() => {
    const w = window as any;
    const app = w.xb.core.scene.children.find((object: any) => object.client?.manipulation);
    const navigation = app.client.session.view().capabilities.navigation;
    return [navigation.available, navigation.nav_goal.available, navigation.nav_joystick.available, navigation.nav_map.available];
  });
  expect(flags).toEqual([false, false, false, true]);
  await aimAtMap(page, "Navigation map robot sphere");
  await setSelection(page, 1);
  await setSelection(page, 0);
  expect(runtime.commands.some(command => command.map_target || command.type === "nav_goal_request")).toBe(false);
  await runtime.close();
});

test("two hand pinch scales the map without sending a goal", async ({ page }) => {
  const runtime = await bootstrap(page, "hand", { navigationMap: "live" });
  await openMap(page);
  await page.evaluate(() => {
    const w = window as any;
    const app = w.xb.core.scene.children.find((object: any) => object.client?.manipulation);
    app.inputController.panels.detachAnchor();
    const face = w.xb.core.scene.getObjectByName("Navigation map face");
    for (const [hand, x] of [["left", -0.45], ["right", 0.45]] as const) {
      const point = face.localToWorld(face.position.clone().set(x, 0.25, 0));
      const origin = point.clone().add(point.clone().set(0, 0.30, 0.08));
      const rotation = face.quaternion.clone().setFromUnitVectors(point.clone().set(0, 0, -1), point.clone().sub(origin).normalize());
      const input = w.questDevice.hands[hand];
      input.position.set(origin.x, origin.y, origin.z);
      input.quaternion.set(rotation.x, rotation.y, rotation.z, rotation.w);
    }
  });
  const frame = async () => page.evaluate(async () => {
    const session = (window as any).xb.core.renderer.xr.getSession();
    await new Promise<void>(resolve => session.requestAnimationFrame(() => session.requestAnimationFrame(() => resolve())));
  });
  await frame();
  await page.evaluate(() => (window as any).questDevice.hands.right.updatePinchValue(1));
  await frame();
  await page.evaluate(() => (window as any).questDevice.hands.left.updatePinchValue(1));
  await frame();
  await expect.poll(() => page.evaluate(() => {
    const w = window as any;
    const app = w.xb.core.scene.children.find((object: any) => object.client?.manipulation);
    return Boolean(app.inputController.mapSecondHand);
  })).toBe(true);
  const initial = await page.evaluate(() => {
    const w = window as any;
    return w.xb.core.scene.children.find((object: any) => object.client?.manipulation).inputController.map.mapRadius;
  });
  await page.evaluate(() => { (window as any).questDevice.hands.left.position.x -= 0.08; });
  await expect.poll(() => page.evaluate(() => {
    const w = window as any;
    return w.xb.core.scene.children.find((object: any) => object.client?.manipulation).inputController.map.mapRadius;
  })).toBeLessThan(initial);
  await page.evaluate(() => {
    (window as any).questDevice.hands.left.updatePinchValue(0);
    (window as any).questDevice.hands.right.updatePinchValue(0);
  });
  await frame();
  expect(runtime.commands.some(command => command.map_target)).toBe(false);
  await runtime.close();
});

test("one rim grip resizes immediately and reverses at maximum without a prior pair", async ({ page }) => {
  const runtime = await bootstrap(page, "controller", { navigationMap: "live" });
  await openMap(page, false);
  await expect.poll(() => page.evaluate(() => (window as any).xb.core.scene
    .getObjectByName("Navigation map resize right").userData.navigationMap.progress)).toBe(1);
  await aimAtMap(page, "Navigation map resize right");
  const radius = () => page.evaluate(() => (window as any).xb.core.scene
    .getObjectByName("Navigation map resize right").userData.navigationMap.physicalRadius);
  const axis = await page.evaluate(() => {
    const handle = (window as any).xb.core.scene.getObjectByName("Navigation map resize right");
    return handle.position.clone().set(0, -1, 0).transformDirection(handle.matrixWorld).toArray() as number[];
  });
  const drag = (distance: number) => moveInput(page, axis.map(value => value * distance), 250);
  const initial = await radius();
  await setSelection(page, 1);
  await drag(.03);
  await expect.poll(radius).toBeCloseTo(initial + .03, 2);
  await drag(.13);
  await expect.poll(radius).toBeCloseTo(.21, 3);
  await drag(-.02);
  await expect.poll(radius).toBeCloseTo(.19, 2);
  await setSelection(page, 0);
  expect(runtime.commands.some(command => command.map_target || command.type === "nav_goal_request")).toBe(false);
  await runtime.close();
});
