import { describe, expect, it, vi } from "vitest";
import type { ARModuleSessionState } from "../src/websocket/ARModuleSession";
import { AgentDraftSession, ReplyPlayback, type RecognitionPort } from "../src/agent/AgentDraftSession";

function fixture(supported = true, graceful = false, stopEnabled = true) {
  let text: Parameters<RecognitionPort["start"]>[0] = () => {};
  let voice: (() => void) | undefined;
  let fail = (_reason: string) => {};
  let started = () => {};
  let ended = () => {};
  let endSpeech = () => {};
  let selected = false;

  const recognition: RecognitionPort = {
    start: vi.fn((onText, onError, onEnd, onStarted, onVoice) => {
      text = onText; fail = onError; ended = onEnd; started = onStarted; voice = onVoice;
    }),
    stop: vi.fn(),
  };
  if (graceful) recognition.finish = vi.fn();
  const synthesis = { speak: vi.fn((_text: string, onEnd: () => void) => { endSpeech = onEnd; }), stop: vi.fn() };
  const send = vi.fn(), estop = vi.fn(), trace = vi.fn();
  const speech = new AgentDraftSession({ recognition: supported ? recognition : null, synthesis, send,
    trace, isSelected: () => selected, emergencyStop: stopEnabled ? estop : undefined });
  speech.tick(1, true, null, true);
  return { speech, recognition, synthesis, send, estop, trace,
    setSelected: (value: boolean) => { selected = value; },
    text: (value: string, final = true, boundary?: boolean) => text(value, final, boundary),
    voice: () => voice?.(), started: () => started(), ended: () => ended(),
    fail: (reason: string) => fail(reason), endSpeech: () => endSpeech() };
}

describe("hold-to-record agent drafts", () => {
  it("allows dictation after a Manual-mode stop clears, keeping capture off while disabled", () => {
    const f = fixture();
    f.speech.tick(2, false, null, true);
    f.speech.interrupt();
    f.speech.tick(3, false, null, true);
    expect(f.speech.beginRecording()).toBe(false);
    expect(f.recognition.start).not.toHaveBeenCalled();
    f.speech.tick(4, true, null, true);
    expect(f.speech.beginRecording()).toBe(true);
    f.started();
    f.text("Retain my message", false);
    f.speech.endRecording(true);
    expect(f.speech.snapshot().prompt).toBe("Retain my message");
    expect(f.send).not.toHaveBeenCalled();
  });

  it("starts only on a hold and labels Listening only after the microphone starts", () => {
    const f = fixture();
    expect(f.recognition.start).not.toHaveBeenCalled(); expect(f.speech.snapshot().status).toBe("Ready");
    expect(f.speech.beginRecording()).toBe(true);
    expect(f.speech.snapshot().status).toBe("Starting microphone…");
    f.started(); expect(f.speech.snapshot().status).toBe("Listening");
    f.speech.endRecording(); expect(f.recognition.stop).toHaveBeenCalled();
    expect(f.speech.snapshot().status).toBe("Ready");
    f.speech.tick(100, true, null, true); expect(f.recognition.start).toHaveBeenCalledOnce();
  });

  it("replaces interim results, appends final segments, and preserves the last interim on release", () => {
    const f = fixture(true, false, false); f.speech.beginRecording(); f.started();
    f.text("go", false); f.text("go forward", false); expect(f.speech.snapshot().prompt).toBe("go forward");
    f.text("go forward"); f.text("then turn", false); f.text("then turn left", false);
    f.speech.endRecording(); expect(f.speech.snapshot().prompt).toBe("go forward then turn left");
    expect(f.send).not.toHaveBeenCalled();
    f.text("late final"); expect(f.speech.snapshot().prompt).toBe("go forward then turn left");
    f.speech.beginRecording(); f.started(); f.text("and stop"); f.speech.endRecording();
    expect(f.speech.snapshot().prompt).toBe("go forward then turn left and stop");
    expect(f.estop).not.toHaveBeenCalled();
  });

  it("sends only on explicit confirmation, rejects sending during capture and clears a successfully sent draft", () => {
    const f = fixture(); f.speech.beginRecording(); f.started(); f.text("agent go home");
    expect(f.speech.submitTyped(f.speech.snapshot().prompt)).toBe(false);
    f.speech.endRecording(); expect(f.send).not.toHaveBeenCalled();
    expect(f.speech.submitTyped(f.speech.snapshot().prompt)).toBe(true);
    expect(f.send).toHaveBeenCalledWith("agent go home"); // dictation does not strip wake words
    expect(f.speech.snapshot().prompt).toBe("");
    expect(f.speech.submitTyped("")).toBe(false);
  });

  it("keeps typed fallback and a draft after permission failure or send failure", () => {
    const f = fixture(); f.speech.setDraft("go home"); f.speech.beginRecording(); f.fail("not-allowed");
    f.speech.tick(2, true, null, true); expect(f.speech.snapshot().status).toBe("Ready");
    expect(f.speech.snapshot().error).toContain("not-allowed");
    expect(f.speech.beginRecording()).toBe(true);
    f.speech.endRecording(true);
    f.send.mockImplementationOnce(() => { throw new Error("connection lost"); });
    expect(f.speech.submitTyped("go home")).toBe(false); expect(f.speech.snapshot().prompt).toBe("go home");
    expect(f.speech.submitTyped("go home")).toBe(true);
    const unavailable = fixture(false); unavailable.setSelected(true);
    expect(unavailable.speech.beginRecording()).toBe(false);
    expect(unavailable.speech.submitTyped("typed input")).toBe(true);
  });

  it("restarts recognition only while held and ignores delayed callbacks after mode or input loss", () => {
    const f = fixture(); f.speech.beginRecording(); f.started(); f.text("go", false); f.ended();
    expect(f.speech.snapshot().status).not.toBe("Listening");
    f.speech.tick(2, true, null, true); expect(f.recognition.start).toHaveBeenCalledTimes(2);
    f.speech.tick(3, false, null, true); f.started(); f.text("late command");
    expect(f.speech.snapshot().status).toBe("Off"); expect(f.speech.snapshot().prompt).toBe("go");
    expect(f.send).not.toHaveBeenCalled();
  });

  it("keeps responses separate from drafts and interrupts synthesis when capture begins", () => {
    const f = fixture(); f.speech.setDraft("draft"); f.speech.tick(2, true, "No client pose", false);
    expect(f.speech.snapshot().response).toBe("No client pose"); expect(f.speech.snapshot().severity).toBe("error");
    expect(f.speech.snapshot().prompt).toBe("draft");
    f.speech.tick(3, true, "No client pose", true); expect(f.synthesis.speak).toHaveBeenCalledOnce();
    f.speech.beginRecording(); f.started(); expect(f.synthesis.stop).toHaveBeenCalled();
    f.speech.endRecording(); f.endSpeech(); expect(f.speech.snapshot().status).not.toBe("Listening");
  });
});

it("finalizes captured audio after release without showing Listening or enabling Send prematurely", () => {
  const f = fixture(true, true); f.speech.beginRecording(); f.started();
  f.text("go for", false); f.speech.endRecording();
  expect(f.recognition.finish).toHaveBeenCalledOnce();
  expect(f.speech.snapshot().status).toBe("Transcribing…");
  expect(f.speech.submitTyped(f.speech.snapshot().prompt)).toBe(false);
  f.text("go forward", true); f.ended();
  expect(f.speech.snapshot().prompt).toBe("go forward");
  expect(f.speech.snapshot().status).toBe("Ready");
  expect(f.send).not.toHaveBeenCalled();
  expect(f.speech.submitTyped(f.speech.snapshot().prompt)).toBe(true);
  f.speech.beginRecording(); f.started(); f.text("turn", false); f.speech.endRecording();
  f.speech.tick(100, true, null, true);
  expect(f.speech.snapshot()).toMatchObject({ status: "Thinking", captureStatus: null });
  f.text("late", true); expect(f.speech.snapshot().prompt).toBe("");
});

it("permits a new hold after temporary speech failures and rejects stale callbacks", () => {
  const f = fixture(); f.speech.setDraft("draft");
  f.speech.beginRecording(); f.started(); f.text("unfinished", false);
  f.fail("no-speech");
  expect(f.speech.snapshot().recognitionAvailable).toBe(true);
  expect(f.speech.snapshot().prompt).toBe("draft");
  expect(f.speech.beginRecording()).toBe(true);
  f.started(); f.fail("network"); expect(f.speech.beginRecording()).toBe(true);
  f.speech.reset(); expect(f.speech.snapshot().prompt).toBe("");
  f.text("late"); expect(f.speech.snapshot().prompt).toBe("");
});

it("appends a new recording to the existing draft without sending it", () => {
  const f = fixture(true, false, false);
  f.speech.setDraft("Go forward.");
  f.speech.beginRecording(); f.started(); f.text("Then turn left."); f.speech.endRecording();
  expect(f.speech.snapshot().prompt).toBe("Go forward. Then turn left.");
  f.speech.beginRecording(); f.started(); f.text("And stop."); f.speech.endRecording();
  expect(f.speech.snapshot().prompt).toBe("Go forward. Then turn left. And stop.");
  expect(f.send).not.toHaveBeenCalled();
});

it("speaks identical replies as distinct events while repeated ticks consume each revision once", () => {
  const f = fixture(false); f.setSelected(true);
  expect(f.speech.submitTyped("first")).toBe(true);
  f.speech.tick(2, true, "Done", true, 1); f.endSpeech();
  f.speech.tick(3, true, "Done", true, 1); expect(f.synthesis.speak).toHaveBeenCalledOnce();
  expect(f.speech.submitTyped("second")).toBe(true);
  f.speech.tick(4, true, "Done", true, 2); expect(f.synthesis.speak).toHaveBeenCalledTimes(2);
  f.speech.tick(5, true, "Done", true, 2); expect(f.synthesis.speak).toHaveBeenCalledTimes(2);
  f.speech.reset(); f.speech.tick(6, true, "Done", true, 3);
  expect(f.synthesis.speak).toHaveBeenCalledTimes(3);
});

it("ignores completion from a replaced utterance and retires synthesis on stop", () => {
  const completions: Array<() => void> = [];
  const speech = new AgentDraftSession({ recognition: null,
    synthesis: { speak: (_text, done) => { completions.push(done); }, stop: () => {} },
    send: () => {}, isSelected: () => true });
  speech.tick(1, true, "A", true, 1);
  speech.tick(2, true, "B", true, 2);
  completions[0]();
  expect(speech.snapshot().status).toBe("Responding");
  completions[1]();
  expect(speech.snapshot().status).toBe("Type a message");
  speech.tick(3, true, "C", true, 3); speech.stop(); completions[2]();
  expect(speech.snapshot().status).toBe("Off");
});

it("passes submitted stop text through as an agent prompt", () => {
  const f = fixture(); f.setSelected(true); f.speech.setDraft("please stop");
  expect(f.estop).not.toHaveBeenCalled();
  expect(f.speech.submitTyped("please stop")).toBe(true);
  expect(f.send).toHaveBeenCalledWith("please stop");
  expect(f.estop).not.toHaveBeenCalled();
});

it("sends selected speech once after a pause and preserves the manual draft", () => {
  const f = fixture();
  f.speech.setDraft("unsent draft");
  f.setSelected(true);
  f.speech.tick(2, true, null, true);
  f.started();
  f.speech.tick(10, true, null, true);
  expect(f.send).not.toHaveBeenCalled();
  f.text("go", false);
  f.speech.tick(10.7, true, null, true);
  f.text("go home");
  f.speech.tick(11.5, true, null, true);
  expect(f.send).not.toHaveBeenCalled();
  f.speech.tick(11.8, true, null, true);

  expect(f.send.mock.calls).toEqual([["go home"]]);
  f.speech.tick(12, true, null, false);
  f.speech.tick(13, true, "Done", true);
  expect(f.speech.isRecording()).toBe(true);
  f.endSpeech();
  f.speech.tick(14, true, "Done", true);
  expect(f.speech.isRecording()).toBe(true);
  f.setSelected(false);
  f.speech.tick(15, true, "Done", true);
  expect(f.speech.snapshot().prompt).toBe("unsent draft");
});

it("interrupts playback and keeps accumulating new turns even while busy", () => {
  const f = fixture(true, true);
  f.setSelected(true);
  f.speech.tick(2, true, null, false);
  f.started();
  f.speech.tick(3, true, "On my way", false);
  expect(f.speech.isSpeaking()).toBe(true);
  f.text("turn", false);
  expect(f.speech.isSpeaking()).toBe(true);
  f.text("turn left", false);
  expect(f.speech.isSpeaking()).toBe(false);
  f.text("turn left");
  f.speech.tick(4, true, "On my way", false);
  f.text("turn right");
  f.speech.tick(5, true, "On my way", false);
  expect(f.send.mock.calls).toEqual([["turn left"], ["turn right"]]);
  expect(f.recognition.start).toHaveBeenCalledOnce();
  expect(f.recognition.finish).not.toHaveBeenCalled();
});

it("routes a standalone stop from an interim transcript immediately and ignores its echo", () => {
  const f = fixture();
  f.setSelected(true);
  f.speech.tick(2, true, null, false);
  f.started();
  f.text("a stopwatch", false);
  expect(f.estop).not.toHaveBeenCalled();
  f.text("please STOP!", false);
  expect(f.estop.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(f.recognition.stop).mock.invocationCallOrder[0]);
  expect(f.estop).toHaveBeenCalledOnce();
  f.text("please stop!");
  f.speech.tick(4, true, null, true);
  expect(f.estop).toHaveBeenCalledOnce();
  expect(f.send).not.toHaveBeenCalled();
  expect(f.speech.isListening()).toBe(false);
});

it.each([false, true])("routes stop immediately during a manual hold (final: %s)", final => {
  const f = fixture();
  f.speech.setDraft("keep this");
  f.speech.beginRecording();
  f.started();
  f.text("drive forward", false);
  f.text("drive forward STOP", final);
  expect(f.estop).toHaveBeenCalledOnce();
  expect(f.send).not.toHaveBeenCalled();
  expect(f.speech.snapshot().prompt).toBe("keep this");
  expect(f.speech.beginRecording()).toBe(false);
});

it("uses the adapter endpoint for cumulative final speech and ignores retired capture events", () => {
  const f = fixture();
  f.setSelected(true);
  f.speech.tick(2, true, "Speaking", false, 1);
  f.started();
  f.voice();
  expect(f.speech.isSpeaking()).toBe(true);
  f.text("turn left", false);
  expect(f.speech.isSpeaking()).toBe(false);
  f.speech.tick(4, true, "Interrupted reply", false, 2);
  expect(f.synthesis.speak).toHaveBeenCalledOnce();
  expect(f.send).not.toHaveBeenCalled();
  f.text("turn left", true, true);
  expect(f.send.mock.calls).toEqual([["turn left"]]);
  f.text("stale interim", false);
  f.ended();
  f.text("late final", true, true);
  f.speech.tick(5, true, "Interrupted reply", false, 2);
  f.started();
  f.text("turn right", true, true);
  expect(f.send.mock.calls).toEqual([["turn left"], ["turn right"]]);
  expect(f.synthesis.speak.mock.calls.map(([text]) => text)).toEqual(["Speaking"]);
});

it("consumes replies received while disabled without replaying them on re-entry", () => {
  const f = fixture();
  f.speech.tick(2, false, "Old reply", true, 1);
  f.speech.tick(3, true, "Old reply", true, 1);
  expect(f.synthesis.speak).not.toHaveBeenCalled();
});

it("drops superseded audio requests and completion callbacks after cancellation", async () => {
  const requests: Array<{ resolve: (audio: Float32Array) => void; reject: () => void }> = [];
  const replyAudio = () => new Promise<Float32Array>((resolve, reject) => {
    requests.push({ resolve, reject: () => reject(new Error("unavailable")) });
  });
  const play = vi.fn((_audio: Float32Array, _done: () => void) => {});
  const stop = vi.fn();
  const finished = vi.fn();
  const cancelReplyAudio = vi.fn();
  const playback = new ReplyPlayback({ replyAudio, cancelReplyAudio }, { play, stop });
  playback.speak("first", finished);
  playback.speak("second", finished);
  playback.speak("third", finished);
  requests[0].resolve(new Float32Array([1]));
  requests[1].reject();
  requests[2].resolve(new Float32Array([3]));
  await Promise.resolve();
  await Promise.resolve();
  expect(play).toHaveBeenCalledOnce();
  expect(play.mock.calls[0][0]).toEqual(new Float32Array([3]));
  playback.stop();
  play.mock.calls[0][1]();
  expect(stop).toHaveBeenCalledTimes(4);
  expect(cancelReplyAudio).toHaveBeenCalledTimes(4);
  expect(finished).not.toHaveBeenCalled();
});

it("muting interrupts voice without suppressing text or microphone capture", () => {
  const f = fixture();
  f.setSelected(true);
  f.speech.tick(2, true, "Hello", true);
  f.started();
  f.speech.setAudioEnabled(false);
  expect(f.speech.isSpeaking()).toBe(false);
  f.speech.tick(3, true, "Still here", true);
  expect(f.speech.snapshot().response).toBe("Still here");
  expect(f.speech.isListening()).toBe(true);
  expect(f.synthesis.speak).toHaveBeenCalledOnce();
  f.speech.setAudioEnabled(true);
  f.speech.tick(4, true, "Welcome", true);
  expect(f.synthesis.speak).toHaveBeenCalledTimes(2);
});

it("keeps a failed spoken stop visible while resuming selected capture", () => {
  const f = fixture();
  f.estop.mockReturnValue(false);
  f.setSelected(true);
  f.speech.tick(2, true, null, true);
  f.started();
  f.text("STOP", false);
  f.speech.tick(3, true, null, true);
  expect(f.speech.snapshot().error).toContain("physical stop");
  expect(f.recognition.start).toHaveBeenCalledTimes(2);
  expect(f.send).not.toHaveBeenCalled();
});

function agentView(overrides: Partial<ARModuleSessionState> = {}): ARModuleSessionState {
  return {
    connection: "ready", agentMessage: null, agentMessageRevision: 0,
    agentDelivery: null, agentDeliveryRevision: 0, capabilities: { agent: { available: true } },
    ...overrides,
  } as ARModuleSessionState;
}

it("keeps a typed prompt thinking through stale idle and stops the animation on the reply revision", () => {
  const f = fixture();
  const idle = agentView({ agentMessage: "Done", agentMessageRevision: 1 });
  f.speech.tickSession(1, idle, true, "agent");
  f.endSpeech();
  expect(f.speech.submitTyped("go home")).toBe(true);
  expect(f.speech.snapshot()).toMatchObject({ status: "Thinking", pendingOutput: "Thinking.", response: "Done" });
  f.speech.tickSession(1.5, idle, true, "agent");
  expect(f.speech.snapshot().pendingOutput).toBe("Thinking..");
  const accepted = { ...idle, agentDelivery: "accepted" as const, agentDeliveryRevision: 1, agentDeliveryMessageRevision: 1 };
  f.speech.tickSession(2, accepted, true, "agent");
  expect(f.speech.snapshot().pendingOutput).toBe("Thinking...");
  f.speech.tickSession(2.5, { ...accepted, agentMessageRevision: 2 }, true, "agent");
  expect(f.speech.snapshot().pendingOutput).toBeUndefined();
  expect(f.speech.agentLabel("agent")).toBe("Agent responding");
  expect(f.synthesis.speak).toHaveBeenCalledTimes(2);
  f.speech.setAudioEnabled(false);
  expect(f.speech.agentLabel("agent")).toBe("Agent idle");
  expect(f.speech.agentLabel("manual")).toBeNull();
});

it("keeps a newer prompt pending when a stale reply arrives before its acknowledgement", () => {
  const f = fixture(false);
  const initial = agentView({ agentIdleRevision: 1 });
  f.speech.tickSession(1, initial, true, "agent");
  f.speech.submitTyped("next turn");
  const staleReply = { ...initial, agentMessage: "Previous reply", agentMessageRevision: 1 };
  f.speech.tickSession(2, staleReply, true, "agent");
  expect(f.speech.snapshot()).toMatchObject({ pendingOutput: "Thinking...", response: "Previous reply" });
  const accepted = { ...staleReply, agentDelivery: "accepted" as const, agentDeliveryRevision: 1,
    agentDeliveryMessageRevision: 1, agentDeliveryIdleRevision: 1 };
  f.speech.tickSession(3, accepted, true, "agent");
  expect(f.speech.snapshot().pendingOutput).toBeDefined();
  f.speech.tickSession(4, { ...accepted, agentMessage: "New reply", agentMessageRevision: 2 }, true, "agent");
  expect(f.speech.snapshot().pendingOutput).toBeUndefined();
});

it("finishes an accepted empty turn on a fresh idle snapshot even if busy was coalesced away", () => {
  const f = fixture(false);
  const idle = agentView({ agentIdleRevision: 1 });
  f.speech.tickSession(1, idle, true, "agent");
  f.speech.submitTyped("tool only");
  const accepted = { ...idle, agentDelivery: "accepted" as const, agentDeliveryRevision: 1,
    agentDeliveryMessageRevision: 0, agentDeliveryIdleRevision: 1 };
  f.speech.tickSession(2, accepted, true, "agent");
  f.speech.tickSession(3, accepted, true, "agent");
  expect(f.speech.snapshot().pendingOutput).toBeDefined();
  f.speech.tickSession(4, { ...accepted, agentIdleRevision: 2 }, true, "agent");
  expect(f.speech.snapshot()).toMatchObject({ status: "Type a message", response: "" });
  expect(f.speech.snapshot().pendingOutput).toBeUndefined();
});

it("keeps a queued automatic turn pending when the previous reply and the next acceptance arrive together", () => {
  const f = fixture();
  f.setSelected(true);
  f.speech.tickSession(1, agentView(), true, "agent");
  f.started();
  f.text("go home", true, true);
  expect(f.speech.snapshot()).toMatchObject({ status: "Thinking", captureStatus: "Listening" });
  f.speech.tickSession(2, agentView({ agentDelivery: "queued", agentDeliveryRevision: 1 }), true, "agent");
  expect(f.speech.snapshot().error).toBe("Waiting for the current turn…");
  const accepted = agentView({ agentMessage: "Previous reply", agentMessageRevision: 1,
    agentDelivery: "accepted", agentDeliveryRevision: 2, agentDeliveryMessageRevision: 1 });
  f.speech.tickSession(3, accepted, true, "agent");
  expect(f.speech.agentLabel("agent")).toBe("Agent responding");
  f.endSpeech();
  expect(f.speech.agentLabel("agent")).toBe("Agent thinking");
  f.speech.tickSession(4, { ...accepted, agentMessage: "New reply", agentMessageRevision: 2 }, true, "agent");
  f.endSpeech();
  expect(f.speech.agentLabel("agent")).toBe("Agent listening");
  expect(f.speech.snapshot().response).toBe("New reply");
});

it("clears rejection, cancellation, interruption and disconnect without reviving an old delivery", () => {
  const f = fixture(false);
  const idle = agentView();
  f.speech.tickSession(1, idle, true, "agent");
  f.speech.submitTyped("first");
  const rejected = agentView({ agentDelivery: "rejected", agentDeliveryRevision: 1 });
  f.speech.tickSession(2, rejected, true, "agent");
  expect(f.speech.snapshot()).toMatchObject({ status: "Type a message", error: "Agent could not accept this prompt." });
  f.speech.submitTyped("next");
  f.speech.tickSession(3, rejected, true, "agent");
  expect(f.speech.agentLabel("agent")).toBe("Agent thinking");
  const cancelled = agentView({ agentDelivery: "accepted", agentDeliveryRevision: 2, agentDeliveryIdleRevision: 0, agentIdleRevision: 1 });
  f.speech.tickSession(4, cancelled, true, "agent");
  expect(f.speech.agentLabel("agent")).toBe("Agent idle");
  f.speech.submitTyped("interrupted");
  f.speech.interrupt();
  expect(f.speech.snapshot().pendingOutput).toBeUndefined();
  f.speech.tickSession(5, agentView({ connection: "disconnected" }), true, "agent");
  expect(f.speech.snapshot().status).toBe("Off");
  f.speech.tickSession(6, idle, true, "agent");
  expect(f.speech.agentLabel("agent")).toBe("Agent idle");
});

it("shows responding only when reply audio is actually playing", () => {
  let playing = false;
  const speech = new AgentDraftSession({ recognition: null,
    synthesis: { get isPlaying() { return playing; }, speak: vi.fn(), stop: () => { playing = false; } },
    send: vi.fn(), isSelected: () => false });
  speech.tickSession(1, agentView(), true, "agent");
  speech.submitTyped("go home");
  speech.tickSession(2, agentView({ agentMessage: "Done", agentMessageRevision: 1,
    agentDelivery: "accepted", agentDeliveryRevision: 1, agentDeliveryMessageRevision: 0 }), true, "agent");
  expect(speech.snapshot()).toMatchObject({ response: "Done", status: "Type a message" });
  playing = true;
  expect(speech.agentLabel("agent")).toBe("Agent responding");
  speech.setAudioEnabled(false);
  expect(playing).toBe(false);
  expect(speech.agentLabel("agent")).toBe("Agent idle");
});

it.each(["network", "Audio connection unavailable", "Dictation audio backed up"])(
  "retries transient %s with a bounded delay and retires incomplete speech", reason => {
  const f = fixture();
  f.setSelected(true);
  f.speech.tick(2, true, null, true);
  f.started();
  f.text("go", false);
  const oldText = vi.mocked(f.recognition.start).mock.calls[0][0];
  f.fail(reason);
  expect(f.speech.snapshot()).toMatchObject({ prompt: "", retryMicrophone: false });
  oldText("go home", true, true);
  f.speech.tick(2.49, true, null, true);
  expect(f.recognition.start).toHaveBeenCalledOnce();
  f.speech.tick(2.5, true, null, true);
  f.started();
  f.fail("network");
  f.speech.tick(3.5, true, null, true);
  f.started();
  f.fail("network");
  f.speech.tick(5.5, true, null, true);
  f.started();
  f.fail("network");
  f.speech.tick(60, true, null, true);
  expect(f.recognition.start).toHaveBeenCalledTimes(4);
  expect(f.speech.snapshot().retryMicrophone).toBe(true);
  expect(f.send).not.toHaveBeenCalled();
  expect(f.trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "capture-retry", atS: 2 }));
  f.speech.retry();
  f.speech.tick(61, true, null, true);
  expect(f.recognition.start).toHaveBeenCalledTimes(5);
});

it("requires a deliberate retry after a permission denial, even if the error also mentions a timeout", () => {
  const f = fixture();
  f.setSelected(true);
  f.speech.tick(2, true, null, true);
  f.fail("Microphone permission denied after timeout");
  f.speech.tick(30, true, null, true);
  f.setSelected(false);
  f.speech.tick(31, true, null, true);
  f.setSelected(true);
  f.speech.tick(32, true, null, true);
  expect(f.recognition.start).toHaveBeenCalledOnce();
  expect(f.speech.snapshot().retryMicrophone).toBe(true);
  f.speech.retry();
  f.speech.tick(33, true, null, true);
  expect(f.recognition.start).toHaveBeenCalledTimes(2);
});

it("ignores acoustic noise and reply echo, but immediately routes spoken Stop during playback", () => {
  const f = fixture();
  f.setSelected(true);
  f.speech.tick(2, true, "I am on my way.", true, 1);
  f.started();
  f.voice();
  f.text("I am on my way", false);
  expect(f.speech.isSpeaking()).toBe(true);
  f.endSpeech();
  f.speech.tick(4, true, "I am on my way.", true, 1);
  f.text("on my way", true, true);
  expect(f.send).not.toHaveBeenCalled();
  f.speech.tick(5, true, "Proceeding now", true, 2);
  f.text("stop", false);
  expect(f.estop).toHaveBeenCalledOnce();
  expect(f.speech.isSpeaking()).toBe(false);
});

it("only requests the latest server-authorized reply after manual recording", () => {
  const f = fixture(true, true);
  f.speech.beginRecording(); f.started();
  f.speech.tick(2, true, "First reply", true, 1);
  f.speech.endRecording();
  f.speech.tick(3, true, "Second reply", true, 2);
  expect(f.synthesis.speak).not.toHaveBeenCalled();
  f.ended();
  f.speech.tick(4, true, "Second reply", true, 2);
  expect(f.synthesis.speak.mock.calls[0][0]).toBe("Second reply");
  f.endSpeech();
  f.speech.tick(5, true, "Second reply", true, 2);
  expect(f.synthesis.speak).toHaveBeenCalledOnce();
});

it("retires playing and delayed replies during navigation takeover without closing capture", () => {
  const f = fixture();
  f.setSelected(true);
  f.speech.tickSession(1, agentView({ agentMessage: "Heading there.", agentMessageRevision: 1 }), true, "agent");
  f.started();
  const late = agentView({ agentMessage: "Late reply", agentMessageRevision: 2 });
  f.speech.tickSession(2, { ...late, interaction: { authority: { kind: "live" } } as never }, true, "agent");
  f.speech.tickSession(3, late, true, "agent");
  expect(f.speech.isListening()).toBe(true);
  expect(f.speech.isSpeaking()).toBe(false);
  expect(f.synthesis.speak).toHaveBeenCalledOnce();
});
