import { expect, it, vi } from "vitest";
import { RobotSelection, getRobotActivityState } from "../src/robot/RobotPresentation";

it("owns eligible selection and notifies only on transitions", () => {
  const selection = new RobotSelection(), changed = vi.fn();
  const unsubscribe = selection.subscribe(changed);
  selection.toggle(); expect(selection.isSelected()).toBe(false);
  selection.setEligible(true); selection.toggle(); selection.setSelected(true);
  expect(changed.mock.calls).toEqual([[true]]);
  selection.setEligible(false); expect(selection.isSelected()).toBe(false);
  selection.setEligible(true); expect(selection.isSelected()).toBe(false);
  unsubscribe(); selection.toggle(); expect(changed.mock.calls).toEqual([[true], [false]]);
});

it("prioritizes shared E-stop above navigation, agent, and voice activity and clears on resume", () => {
  const view = { nav: { state: "following_path", outcome: null },
    state: { agent: { idle: false }, safety: { stopped: true, can_resume: true } } };
  const voice = { ttsPlaying: true, asrRunning: true };
  expect(getRobotActivityState(view as never, voice)).toBe("Stopped");
  view.state.safety.stopped = false;
  expect(getRobotActivityState(view as never, voice)).toBe("Executing");
});

it("restores selection only for the same wearer, robot and confirmed mode", () => {
  const selection = new RobotSelection();
  const ready = (client = "a", robot = "Go2", mode = "agent") => selection.sync({
    connection: "ready", hello: { client_id: client, robot: { display_name: robot } },
    interaction: mode ? { mode } : null,
  } as never, true);
  ready();
  selection.toggle();
  selection.sync({ connection: "failed" } as never, false);
  expect(selection.isSelected()).toBe(false);
  ready("a", "Go2", "");
  expect(selection.isSelected()).toBe(false);
  ready();
  expect(selection.isSelected()).toBe(true);
  ready("b");
  expect(selection.isSelected()).toBe(false);
  selection.toggle();
  ready("b", "Arm");
  expect(selection.isSelected()).toBe(false);
  selection.toggle();
  ready("b", "Arm", "manual");
  expect(selection.isSelected()).toBe(false);
});
