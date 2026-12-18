import { beforeEach, expect, it, vi } from "vitest";
import { setMockTime } from "../setup/lens-globals";
import { SpecsTextToSpeech } from "../../Assets/Scripts/DimOSSpecsClient/agent/SpecsSpeechAdapters";

beforeEach(() => setMockTime(0));

function playbackFixture() {
  const samples = new Float32Array([0.25, -0.5, 0.75]);
  const replyAudio = vi.fn(async (): Promise<Float32Array> => samples);
  const enqueueAudioFrame = vi.fn<(frame: Float32Array, size: vec3) => void>();
  const output = {
    control: { sampleRate: 24000, maxFrameSize: 1200, enqueueAudioFrame },
  } as unknown as AudioTrackAsset;
  const audio = {
    enabled: true,
    isEnabledInHierarchy: true,
    play: vi.fn(),
    stop: vi.fn(),
  };
  const session = { replyAudio, cancelReplyAudio: vi.fn() };
  const tts = new SpecsTextToSpeech(session, audio as unknown as AudioComponent, output);
  return { audio, tts, replyAudio, samples, enqueueAudioFrame };
}

it("plays returned PCM and reports completion once", async () => {
  const { audio, tts, replyAudio, samples, enqueueAudioFrame } = playbackFixture();
  const done = vi.fn();
  tts.speak("Hello", done);
  expect(replyAudio).toHaveBeenCalledWith("Hello");
  await vi.waitFor(() => {
    tts.tick();
    expect(audio.play).toHaveBeenCalledOnce();
  });
  const frames = enqueueAudioFrame.mock.calls;
  expect(frames.map(([frame, size]) => [frame.length, size.x])).toEqual([[samples.length, samples.length]]);
  expect(frames.flatMap(([frame]) => Array.from(frame)))
    .toEqual(Array.from(samples));
  setMockTime(1);
  tts.tick();
  tts.tick();
  expect(tts.isPlaying).toBe(false);
  expect(done).toHaveBeenCalledOnce();
});

it("ignores PCM arriving after cancellation", async () => {
  const { audio, tts, replyAudio, samples, enqueueAudioFrame } = playbackFixture();
  let resolve!: (pcm: Float32Array) => void;
  const pending = new Promise<Float32Array>(done => { resolve = done; });
  replyAudio.mockReturnValueOnce(pending);
  const done = vi.fn();
  tts.speak("Canceled reply", done);
  tts.stop();
  resolve(samples);
  await pending;
  tts.tick();
  expect(tts.isPlaying).toBe(false);
  expect(enqueueAudioFrame).not.toHaveBeenCalled();
  expect(audio.play).not.toHaveBeenCalled();
  expect(done).not.toHaveBeenCalled();
});

it("interrupts active audio without delivering the canceled completion", async () => {
  const { audio, tts } = playbackFixture();
  const done = vi.fn();
  tts.speak("Interrupt this reply", done);
  await vi.waitFor(() => expect(audio.play).toHaveBeenCalledOnce());
  expect(tts.isPlaying).toBe(true);
  tts.stop();
  setMockTime(1);
  tts.tick();
  expect(audio.stop).toHaveBeenCalledOnce();
  expect(tts.isPlaying).toBe(false);
  expect(done).not.toHaveBeenCalled();
});

it("reports a rejected audio request without starting playback", async () => {
  const { audio, tts, replyAudio, enqueueAudioFrame } = playbackFixture();
  replyAudio.mockRejectedValueOnce(new Error("reply service unavailable"));
  const done = vi.fn();
  tts.speak("Unavailable reply", done);
  await vi.waitFor(() => expect(done).toHaveBeenCalledWith(expect.any(String)));
  expect(tts.isPlaying).toBe(false);
  expect(enqueueAudioFrame).not.toHaveBeenCalled();
  expect(audio.play).not.toHaveBeenCalled();
});

it("reports native enqueue failure and stops playback", async () => {
  const { audio, tts, enqueueAudioFrame } = playbackFixture();
  enqueueAudioFrame.mockImplementationOnce(() => { throw new Error("audio output unavailable"); });
  const done = vi.fn();
  tts.speak("Reply", done);
  await vi.waitFor(() => expect(done).toHaveBeenCalledWith(expect.any(String)));
  tts.tick();
  expect(done).toHaveBeenCalledOnce();
  expect(audio.stop).toHaveBeenCalledWith(false);
  expect(tts.isPlaying).toBe(false);
});

it("clears failed playback without enqueueing audio or completing twice", async () => {
  const { audio, tts, enqueueAudioFrame } = playbackFixture();
  audio.play.mockImplementationOnce(() => { throw new Error("Audio disabled"); });
  const done = vi.fn();
  tts.speak("Hello", done);
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
  tts.tick();
  expect(tts.isPlaying).toBe(false);
  expect(enqueueAudioFrame).not.toHaveBeenCalled();
  expect(done).toHaveBeenCalledOnce();
});
