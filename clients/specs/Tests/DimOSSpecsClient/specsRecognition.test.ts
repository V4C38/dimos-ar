import { beforeEach, expect, it, vi } from "vitest";
import { setMockTime } from "../setup/lens-globals";
import { SpecsAgentController, type AgentSpeechControllerDeps } from "../../Assets/Scripts/DimOSSpecsClient/agent/SpecsAgentController";
import { SpecsMicrophone } from "../../Assets/Scripts/DimOSSpecsClient/agent/SpecsSpeechAdapters";

beforeEach(() => setMockTime(0));

function microphoneFixture() {
  const frame = new Float32Array(1200).fill(0.25);
  const control = {
    sampleRate: 24000,
    maxFrameSize: frame.length * 2,
    start: vi.fn(),
    stop: vi.fn(),
    getAudioFrame: vi.fn((_target: Float32Array) => ({ x: 0 })),
  };
  const microphone = new SpecsMicrophone({ control } as unknown as AudioTrackAsset);
  const samples = vi.fn(), error = vi.fn(), started = vi.fn();
  const queueFrame = () => control.getAudioFrame.mockImplementationOnce(target => {
    target.set(frame);
    return { x: frame.length };
  });
  return { control, microphone, frame, samples, error, started, queueFrame };
}

it("starts native capture and forwards the samples read on a tick", () => {
  const { control, microphone, frame, samples, error, started, queueFrame } = microphoneFixture();
  microphone.start(samples, error, started);
  expect(control.start).toHaveBeenCalledOnce();
  expect(started).not.toHaveBeenCalled();

  queueFrame();
  setMockTime(0.05);
  microphone.tick();
  expect(started).toHaveBeenCalledOnce();
  expect(samples).toHaveBeenCalledOnce();
  expect(samples).toHaveBeenCalledWith(frame);
  expect(error).not.toHaveBeenCalled();
  microphone.stop();
});

it("stops reading on cancellation and forwards new frames to the next capture", () => {
  const { control, microphone, samples, error, started, queueFrame } = microphoneFixture();
  microphone.start(samples, error, started);
  microphone.stop();
  expect(control.stop).toHaveBeenCalledOnce();
  control.getAudioFrame.mockClear();
  microphone.tick();
  expect(control.getAudioFrame).not.toHaveBeenCalled();

  const newSamples = vi.fn();
  microphone.start(newSamples, error, started);
  queueFrame();
  setMockTime(0.05);
  microphone.tick();
  expect(newSamples).toHaveBeenCalledOnce();
  expect(samples).not.toHaveBeenCalled();
  microphone.stop();
});

it("reports native microphone startup failure without starting the capture", () => {
  const { control, microphone, samples, error, started } = microphoneFixture();
  control.start.mockImplementationOnce(() => { throw new Error("microphone unavailable"); });
  microphone.start(samples, error, started);
  microphone.tick();
  expect(error).toHaveBeenCalledOnce();
  expect(started).not.toHaveBeenCalled();
  expect(samples).not.toHaveBeenCalled();
});

it("stops capture when reading a native frame fails", () => {
  const { control, microphone, samples, error, started } = microphoneFixture();
  microphone.start(samples, error, started);
  control.getAudioFrame.mockImplementationOnce(() => { throw new Error("microphone disconnected"); });
  microphone.tick();
  microphone.tick();
  expect(error).toHaveBeenCalledOnce();
  expect(control.stop).toHaveBeenCalledOnce();
  expect(control.getAudioFrame).toHaveBeenCalledOnce();
  expect(samples).not.toHaveBeenCalled();
});

it("releases a stalled input and recovers when the next hold produces audio", () => {
  const f = microphoneFixture();
  f.microphone.start(f.samples, f.error, f.started);
  setMockTime(5);
  f.microphone.tick();
  expect(f.error).toHaveBeenCalledWith(expect.stringContaining("permission"));
  expect(f.control.stop).toHaveBeenCalledOnce();
  expect(f.started).not.toHaveBeenCalled();
  f.microphone.start(f.samples, f.error, f.started);
  f.queueFrame();
  f.microphone.tick();
  expect(f.started).toHaveBeenCalledOnce();
  f.microphone.stop();
});

it("measures local input after skipped setup and releases it on release or mode change", () => {
  const { control, queueFrame } = microphoneFixture();
  const openSpeech = vi.fn(), sendText = vi.fn();
  let agent = true;
  const controller = new SpecsAgentController({
    microphone: { control } as unknown as AudioTrackAsset,
    session: {
      view: () => ({ connection: "disconnected", state: null, capabilities: null,
        agentMessage: null, agentMessageRevision: 0 }) as ReturnType<AgentSpeechControllerDeps["session"]["view"]>,
      openSpeech, sendText,
    },
    tts: { tick: vi.fn(), stop: vi.fn(), speak: vi.fn() },
    getOperatingMode: () => agent ? "agent" : "manual",
    isSelected: () => false,
    isSetupCompleted: () => true,
    emergencyStop: vi.fn(),
  });
  controller.bind();
  expect(controller.beginRecording()).toBe(true);
  queueFrame();
  controller.tick();
  expect(controller.microphoneLevel).toBe(0.25);
  controller.endRecording();
  expect(controller.microphoneLevel).toBeNull();
  expect(controller.beginRecording()).toBe(true);
  agent = false;
  controller.tick();
  expect(controller.microphoneLevel).toBeNull();
  expect(control.stop).toHaveBeenCalledTimes(2);
  expect(openSpeech).not.toHaveBeenCalled();
  expect(sendText).not.toHaveBeenCalled();
  controller.dispose();
});
