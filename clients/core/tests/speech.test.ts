import { expect, it, vi } from "vitest";
import { AgentDraftSession, StreamingRecognition, type MicrophonePort } from "../src/agent/AgentDraftSession";
import { requestUserMessage } from "../src/agent/AgentTransport";
import { ARModuleSession } from "../src/websocket/ARModuleSession";
import { createTrackingOriginStore, FakeClock, FakeTransport, helloAt } from "./support/SessionFixture";

function fixture(delayBulk = false) {
  const transport = new FakeTransport();
  const clock = new FakeClock();
  const session = new ARModuleSession({ transport, clock, clientTrackingOriginStore: createTrackingOriginStore() });
  if (delayBulk) vi.spyOn(transport.bulk, "connect").mockImplementationOnce(() => {});
  const control = vi.spyOn(transport.bulk, "sendText");
  const audio = vi.spyOn(transport.bulk, "sendBinary").mockImplementation(() => {});
  const receive = (message: object) => session.onTransportText(JSON.stringify(message) + "\n");
  session.start();
  session.onTransportOpen();
  receive({ ...helloAt(0, { agent: { available: true, reason: null } }), speech_transcription: true });
  session.tick();

  let samples: Parameters<MicrophonePort["start"]>[0] = () => {};
  const mic = {
    start: vi.fn<MicrophonePort["start"]>((onSamples, _onError, started) => {
      samples = onSamples;
      started();
    }),
    stop: vi.fn(),
  };
  const recognition = new StreamingRecognition(session, mic);
  const trace = vi.fn();
  let selected = false;
  const draft = new AgentDraftSession({
    trace, recognition, synthesis: null, isSelected: () => selected,
    send: text => requestUserMessage(session, text),
  });
  const tick = () => draft.tickSession(clock.nowS, session.view(), true, "agent");
  tick();
  return {
    connectBulk() { transport.bulk.connect(); session.tick(); },
    session, clock, mic, draft, audio, tick, control, transport, trace, captureCallback: () => samples,
    select(value: boolean) { selected = value; tick(); },
    emit(length: number, amplitude = 0) { samples(new Float32Array(length).fill(amplitude)); },
    frames(type: string): Array<{ type: string; request_id: string }> {
      return control.mock.calls.map(([frame]) => JSON.parse(frame)).filter(frame => frame.type === type);
    },
    prompts() {
      return transport.texts.map(frame => JSON.parse(frame)).filter(frame => frame.type === "user_message_request");
    },
    result(request_id: string, status: "ready" | "partial" | "completed" | "rejected", fields = {}) {
      receive({ type: "speech_transcription_result", request_id, status, ...fields });
    },
  };
}

it("queues microphone samples until ready and sends clipped little-endian PCM on bulk", () => {
  const f = fixture();
  expect(f.draft.beginRecording()).toBe(true);
  const [{ request_id }] = f.frames("speech_start");
  f.captureCallback()(Float32Array.of(-2, -0.5, 0, 0.5, 2));
  expect(f.audio).not.toHaveBeenCalled();
  f.result(request_id, "ready");

  const [[packet]] = f.audio.mock.calls;
  expect(Array.from(packet.subarray(0, 4))).toEqual([65, 82, 86, 49]);
  const pcm = new DataView(packet.buffer, packet.byteOffset + 4, packet.byteLength - 4);
  expect(Array.from({ length: 5 }, (_, index) => pcm.getInt16(index * 2, true)))
    .toEqual([-32768, -16384, 0, 16384, 32767]);
  expect(f.prompts()).toEqual([]);
});

it("hands microphone capture from manual hold to selected speech and ignores retired callbacks", () => {
  const f = fixture();
  f.draft.beginRecording();
  const [{ request_id: manual }] = f.frames("speech_start");
  f.result(manual, "ready");
  f.result(manual, "partial", { text: "keep my draft" });
  const retiredSamples = f.captureCallback();

  f.select(true);
  const [, { request_id: automatic }] = f.frames("speech_start");
  expect(automatic).not.toBe(manual);
  expect(f.frames("speech_cancel").map(frame => frame.request_id)).toEqual([manual]);
  f.result(automatic, "ready");
  retiredSamples(new Float32Array(2400).fill(0.5));
  f.result(manual, "completed", { text: "obsolete" });
  expect(f.audio).not.toHaveBeenCalled();
  expect(f.prompts()).toEqual([]);
  expect(f.draft.snapshot().prompt).toBe("");

  f.select(false);
  expect(f.frames("speech_cancel").map(frame => frame.request_id)).toEqual([manual, automatic]);
  expect(f.draft.snapshot().prompt).toBe("keep my draft");
});

it("commits repeated selected utterances on one second of acoustic silence", () => {
  const f = fixture();
  f.select(true);
  const [{ request_id }] = f.frames("speech_start");
  f.result(request_id, "ready");

  for (const [index, command] of ["turn left", "turn right"].entries()) {
    f.emit(2400, 0.1);
    f.result(request_id, "partial", { text: "turn" });
    f.clock.nowS += 5;
    f.tick();
    f.emit(23999);
    expect(f.frames("speech_commit")).toHaveLength(index);
    expect(f.prompts()).toHaveLength(index);
    f.emit(1);
    expect(f.frames("speech_commit")).toHaveLength(index + 1);
    expect(f.prompts()).toHaveLength(index);
    f.result(request_id, "completed", { text: command });
    expect(f.prompts()).toHaveLength(index + 1);
    expect(f.prompts()[index]).toMatchObject({ text: command });
  }
  expect(f.frames("speech_start")).toHaveLength(1);
  expect(f.draft.isListening()).toBe(true);
});

it("flushes a manual release on readiness and keeps the final text as a draft", () => {
  const f = fixture();
  f.draft.beginRecording();
  const [{ request_id }] = f.frames("speech_start");
  f.emit(2400, 0.1);
  f.draft.endRecording();
  expect(f.draft.snapshot().status).toBe("Transcribing…");
  expect(f.frames("speech_commit")).toEqual([]);
  expect(f.audio).not.toHaveBeenCalled();
  f.result(request_id, "ready");
  expect(f.audio).toHaveBeenCalledOnce();
  expect(f.frames("speech_commit")).toEqual([{ type: "speech_commit", request_id }]);
  f.result(request_id, "partial", { text: "go" });
  expect(f.draft.snapshot().status).toBe("Transcribing…");
  expect(f.draft.submitTyped("go")).toBe(false);
  f.result(request_id, "completed", { text: "go home" });
  expect(f.draft.snapshot()).toMatchObject({ prompt: "go home", status: "Ready" });
  expect(f.frames("speech_cancel")).toEqual([{ type: "speech_cancel", request_id }]);
  expect(f.prompts()).toEqual([]);
});

it("surfaces rejection, permits another manual hold, and retires it on disconnect", () => {
  const f = fixture();
  f.draft.beginRecording();
  const [{ request_id: rejected }] = f.frames("speech_start");
  f.result(rejected, "rejected", { message: "OpenAI unavailable" });
  expect(f.draft.snapshot().error).toContain("OpenAI unavailable");
  expect(f.draft.isListening()).toBe(false);

  expect(f.draft.beginRecording()).toBe(true);
  const [, { request_id: active }] = f.frames("speech_start");
  f.result(rejected, "completed", { text: "stale" });
  f.result(active, "ready");
  f.result(active, "partial", { text: "keep this" });
  expect(f.draft.snapshot()).toMatchObject({ error: null, prompt: "keep this" });
  const retiredSamples = f.captureCallback();

  f.session.onTransportClose();
  expect(f.session.view().connection).toBe("failed");
  expect(f.draft.snapshot().error).toContain("Disconnected while transcribing");
  expect(f.draft.isListening()).toBe(false);
  retiredSamples(new Float32Array(2400).fill(0.5));
  expect(f.audio).not.toHaveBeenCalled();
  expect(f.prompts()).toEqual([]);
});

it("keeps the first utterance when selection beats the audio handshake", () => {
  const f = fixture(true);
  f.select(true);
  f.emit(2400, 0.3);
  expect(f.frames("speech_start")).toHaveLength(0);
  f.connectBulk();
  const [{ request_id }] = f.frames("speech_start");
  f.result(request_id, "ready");
  expect(f.audio).toHaveBeenCalledOnce();
  expect(f.draft.snapshot().error).toBeNull();
});

it("cancels selection before the audio handshake without opening a stale stream", () => {
  const f = fixture(true);
  f.select(true);
  f.select(false);
  f.connectBulk();
  expect(f.frames("speech_start")).toHaveLength(0);
  expect(f.draft.isListening()).toBe(false);
});

it("clears unrecognized speech without sending interim commands or disabling capture", () => {
  const f = fixture();
  f.select(true);
  const [{ request_id }] = f.frames("speech_start");
  f.result(request_id, "ready");
  f.emit(2400, .1); f.emit(24000);
  f.result(request_id, "partial", { text: "go" });
  f.result(request_id, "completed", { text: "" });
  expect(f.prompts()).toHaveLength(0);
  expect(f.draft.isListening()).toBe(true);
  f.emit(2400, .1); f.emit(24000);
  f.result(request_id, "completed", { text: "where are you" });
  expect(f.prompts()).toHaveLength(1);
});

it("does not start capture if sending speech_start disconnects synchronously", () => {
  const f = fixture();
  f.control.mockImplementationOnce(() => { throw new Error("disconnected"); });
  f.select(true);
  expect(f.mic.start).not.toHaveBeenCalled();
  expect(f.draft.snapshot().error).toMatch(/disconnect/i);
});

it.each([true, false])("rejects delayed turns even before a clock tick (tick: %s)", tick => {
  const f = fixture();
  f.select(true);
  const [{ request_id }] = f.frames("speech_start");
  f.result(request_id, "ready");
  f.emit(2400, .1); f.emit(24000);
  f.clock.nowS = 8;
  f.emit(2400, .1); f.emit(24000);
  f.clock.nowS = 11;
  if (tick) f.session.tick();
  f.result(request_id, "completed", { text: "move" });
  expect(f.prompts()).toEqual([]);
  expect(f.frames("speech_cancel")).toHaveLength(1);
  expect(f.draft.snapshot().retryMicrophone).toBe(false);
  f.tick();
  f.clock.nowS += 0.5;
  f.tick();
  expect(f.frames("speech_start")).toHaveLength(2);
});

it("retires a congested microphone before adding more audio", () => {
  const f = fixture();
  f.select(true);
  const [{ request_id }] = f.frames("speech_start");
  f.result(request_id, "ready");
  Object.assign(f.transport.bulk, { bufferedAmount: () => 300000 });
  f.emit(2400, .1);
  expect(f.audio).not.toHaveBeenCalled();
  expect(f.draft.snapshot().error).toContain("congested");
});

it("reports transcription readiness and commit-to-final latency", () => {
  const f = fixture();
  f.select(true);
  const [{ request_id }] = f.frames("speech_start");
  f.clock.nowS = 2; f.tick();
  f.result(request_id, "ready");
  f.clock.nowS = 3; f.tick();
  f.emit(2400, .1); f.emit(24000);
  f.clock.nowS = 4; f.tick();
  f.result(request_id, "completed", { text: "what can you do" });
  expect(f.trace.mock.calls.map(([event]) => [event.stage, event.atS])).toEqual([
    ["capture-start", 0], ["microphone-ready", 0], ["transcription-ready", 2],
    ["utterance-committed", 3], ["transcript-final", 4], ["prompt-sent", 4],
  ]);
  expect(f.trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "transcript-final", elapsedS: 1 }));
});
