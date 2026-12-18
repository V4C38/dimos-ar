import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { browserMicrophone, browserSynthesis } from "../src/agent/BrowserSpeechAdapters";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function audioFixture() {
  const track = { muted: false, readyState: "live", stop: vi.fn(), onended: null as (() => void) | null };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const getUserMedia = vi.fn(async () => stream);
  const close = vi.fn(async () => {});
  const resume = vi.fn(async () => {});
  const addModule = vi.fn(async (_url: string) => {});
  const source = {
    connect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    onended: null as (() => void) | null,
  };
  const worklet = {
    port: { onmessage: null as ((event: { data: Float32Array }) => void) | null, close: vi.fn() },
    connect: vi.fn(),
    disconnect: vi.fn(),
    onprocessorerror: null as (() => void) | null,
  };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  const output = { state: "running" };
  vi.stubGlobal("AudioContext", class {
    get state() { return output.state; }
    audioWorklet = { addModule };
    destination = {};
    close = close;
    resume = resume;
    createMediaStreamSource = () => ({ connect: vi.fn() });
    createBufferSource = () => source;
    createBuffer = (_channels: number, length: number) => ({
      getChannelData: () => new Float32Array(length),
    });
  });
  vi.stubGlobal("AudioWorkletNode", class { constructor() { return worklet; } });
  return { track, stream, close, resume, addModule, getUserMedia, source, worklet, output };
}

it("streams echo-cancelled mono microphone blocks, and ignores queued audio after interruption", async () => {
  const f = audioFixture();
  const mic = browserMicrophone();
  const samples = vi.fn(), error = vi.fn(), started = vi.fn();
  mic.start(samples, error, started);
  await vi.waitFor(() => expect(f.worklet.port.onmessage).not.toBeNull());
  expect(started).not.toHaveBeenCalled();
  expect(f.getUserMedia).toHaveBeenCalledWith({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  expect(f.addModule.mock.calls[0][0]).toContain("MicrophoneWorklet.js");
  const receive = f.worklet.port.onmessage!;
  const block = new Float32Array(1200);
  receive({ data: block });
  expect(started).toHaveBeenCalledOnce();
  expect(started.mock.invocationCallOrder[0]).toBeLessThan(samples.mock.invocationCallOrder[0]);
  mic.stop();
  receive({ data: block });
  expect(samples).toHaveBeenCalledOnce();
  expect(samples).toHaveBeenCalledWith(block);
  expect(f.track.stop).toHaveBeenCalledOnce();
  expect(f.worklet.port.close).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
  expect(error).not.toHaveBeenCalled();
});

it("releases microphone permission granted after cancellation", async () => {
  const f = audioFixture();
  const mic = browserMicrophone();
  let grant!: (stream: typeof f.stream) => void;
  f.getUserMedia.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
  const started = vi.fn(), error = vi.fn();
  mic.start(vi.fn(), error, started);
  mic.stop();
  grant(f.stream);
  await vi.waitFor(() => expect(f.track.stop).toHaveBeenCalledOnce());
  expect(started).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});

it("reports denied microphone permission and frees the audio context", async () => {
  const f = audioFixture();
  f.getUserMedia.mockRejectedValueOnce(new DOMException("Permission denied", "NotAllowedError"));
  const mic = browserMicrophone();
  const started = vi.fn(), error = vi.fn();
  mic.start(vi.fn(), error, started);
  await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining("Allow microphone access")));
  expect(f.close).toHaveBeenCalledOnce();
  expect(started).not.toHaveBeenCalled();
});

it("releases capture after a stalled audio resume and allows retry", async () => {
  vi.useFakeTimers();
  const f = audioFixture();
  f.resume.mockImplementationOnce(() => new Promise(() => {}));
  const mic = browserMicrophone();
  const started = vi.fn(), error = vi.fn();

  mic.start(vi.fn(), error, started);
  await vi.advanceTimersByTimeAsync(2000);
  expect(error).toHaveBeenCalledWith(expect.stringContaining("try again"));
  expect(started).not.toHaveBeenCalled();
  expect(f.track.stop).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();

  mic.start(vi.fn(), error, started);
  await vi.advanceTimersByTimeAsync(0);
  f.worklet.port.onmessage!({ data: new Float32Array(1200) });
  expect(started).toHaveBeenCalledOnce();
  mic.stop();
});

it("releases capture after a worklet error and drops stale samples", async () => {
  const f = audioFixture();
  const mic = browserMicrophone();
  const started = vi.fn(), error = vi.fn(), samples = vi.fn();
  mic.start(samples, error, started);
  await vi.waitFor(() => expect(f.worklet.port.onmessage).not.toBeNull());
  expect(started).not.toHaveBeenCalled();
  const receive = f.worklet.port.onmessage!;
  f.worklet.onprocessorerror!();
  receive({ data: new Float32Array(1200) });
  expect(error).toHaveBeenCalledWith("Microphone audio processing failed.");
  expect(samples).not.toHaveBeenCalled();
  expect(f.track.stop).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
});

it("times out before the first sample, then lets a retry start from a silent audio block", async () => {
  vi.useFakeTimers();
  const f = audioFixture();
  const mic = browserMicrophone();
  const started = vi.fn(), error = vi.fn(), samples = vi.fn();
  mic.start(samples, error, started);
  await vi.advanceTimersByTimeAsync(0);
  const staleReceive = f.worklet.port.onmessage!;
  await vi.advanceTimersByTimeAsync(2000);
  expect(started).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledWith("Microphone stopped sending audio. Try again.");
  expect(f.track.stop).toHaveBeenCalledOnce();

  mic.start(samples, error, started);
  await vi.advanceTimersByTimeAsync(0);
  staleReceive({ data: new Float32Array(1200) });
  expect(started).not.toHaveBeenCalled();
  f.worklet.port.onmessage!({ data: new Float32Array(1200) });
  expect(started).toHaveBeenCalledOnce();
  expect(samples).toHaveBeenCalledOnce();
  mic.stop();
  await vi.advanceTimersByTimeAsync(2000);
  expect(error).toHaveBeenCalledOnce();
});

it("detects mute during capture even while the worklet keeps producing blocks", async () => {
  vi.useFakeTimers();
  const f = audioFixture();
  const mic = browserMicrophone();
  const started = vi.fn(), error = vi.fn(), samples = vi.fn();
  mic.start(samples, error, started);
  await vi.advanceTimersByTimeAsync(0);
  const receive = f.worklet.port.onmessage!;
  const block = new Float32Array(1200);
  receive({ data: block });
  await vi.advanceTimersByTimeAsync(1500);
  receive({ data: block });
  f.track.muted = true;
  await vi.advanceTimersByTimeAsync(1500);
  receive({ data: block });
  expect(samples).toHaveBeenCalledTimes(2);
  expect(error).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(500);
  expect(error).toHaveBeenCalledWith("Microphone is muted. Unmute it and try again.");
  expect(f.track.stop).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
});

it.each([44100, 48000])("resamples %i Hz capture into consecutive 50 ms blocks", (sampleRate) => {
  let processor!: { process(inputs: Float32Array[][]): boolean };
  const postMessage = vi.fn<(block: Float32Array, transfer: ArrayBuffer[]) => void>();
  const code = readFileSync(new URL("../src/agent/MicrophoneWorklet.js", import.meta.url), "utf8");
  runInNewContext(code, {
    sampleRate,
    AudioWorkletProcessor: class { port = { postMessage }; },
    registerProcessor: (_name: string, Constructor: new () => typeof processor) => {
      processor = new Constructor();
    },
  });
  const input = new Float32Array(sampleRate / 10);
  input.fill(0.25, 0, input.length / 2);
  input.fill(-2, input.length / 2);
  for (let offset = 0; offset < input.length; offset += 128) {
    expect(processor.process([[input.subarray(offset, offset + 128)]])).toBe(true);
  }
  expect(postMessage).toHaveBeenCalledTimes(2);
  for (const [index, [block, transfer]] of postMessage.mock.calls.entries()) {
    expect(block).toHaveLength(1200);
    expect(block.every(sample => sample === (index === 0 ? 0.25 : -1))).toBe(true);
    expect(transfer).toEqual([block.buffer]);
  }
});

it("discards interrupted replies before playback and ignores completion from stopped audio", async () => {
  const f = audioFixture();
  let resolve!: (samples: Float32Array) => void;
  const replyAudio = vi.fn(async (): Promise<Float32Array> => new Float32Array(1200));
  replyAudio.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const synthesis = browserSynthesis({ replyAudio, cancelReplyAudio: vi.fn() });
  const done = vi.fn();
  synthesis.speak("old reply", done);
  expect(synthesis.isPlaying).toBe(false);
  synthesis.stop();
  resolve(new Float32Array(1200));
  await Promise.resolve();
  expect(f.source.start).not.toHaveBeenCalled();

  synthesis.speak("next reply", done);
  await vi.waitFor(() => expect(f.source.start).toHaveBeenCalledOnce());
  expect(synthesis.isPlaying).toBe(true);
  const ended = f.source.onended!;
  synthesis.stop();
  ended();
  expect(synthesis.isPlaying).toBe(false);
  expect(f.source.stop).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
  expect(done).not.toHaveBeenCalled();
});

it("reports playback resume failure and releases the audio context", async () => {
  const f = audioFixture();
  f.resume.mockRejectedValueOnce(new Error("Audio output unavailable"));
  const synthesis = browserSynthesis({ replyAudio: async () => new Float32Array(1200), cancelReplyAudio: vi.fn() });
  const done = vi.fn();
  synthesis.speak("reply", done);
  await vi.waitFor(() => expect(done).toHaveBeenCalledWith("AI voice unavailable. See text reply."));
  expect(f.source.stop).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
});

it("times out stalled playback and ignores a late resume after retry", async () => {
  vi.useFakeTimers();
  const f = audioFixture();
  f.output.state = "suspended";
  let resumeFirst!: () => void;
  f.resume.mockImplementationOnce(() => new Promise(resolve => { resumeFirst = resolve; }));
  const synthesis = browserSynthesis({ replyAudio: async () => new Float32Array(1200), cancelReplyAudio: vi.fn() });
  const done = vi.fn();
  synthesis.speak("first reply", done);
  await vi.advanceTimersByTimeAsync(0);
  expect(synthesis.isPlaying).toBe(false);
  await vi.advanceTimersByTimeAsync(2000);
  expect(done).toHaveBeenCalledWith("AI voice unavailable. See text reply.");
  expect(f.source.stop).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();

  f.output.state = "running";
  synthesis.speak("next reply", done);
  await vi.advanceTimersByTimeAsync(0);
  expect(synthesis.isPlaying).toBe(true);
  resumeFirst();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.source.start).toHaveBeenCalledTimes(2);
  expect(done).toHaveBeenCalledOnce();
  f.source.onended!();
  expect(synthesis.isPlaying).toBe(false);
  expect(done).toHaveBeenCalledTimes(2);
});
