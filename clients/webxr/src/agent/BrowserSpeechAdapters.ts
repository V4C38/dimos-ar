import { ReplyPlayback, type SynthesisPort } from "@dimos-ar-client/agent/AgentDraftSession";
import { microphoneAccessError } from "./BrowserMicrophonePermission";
import microphoneWorkletUrl from "./MicrophoneWorklet.js?url&no-inline";

const AUDIO_RESUME_TIMEOUT_MS = 2000;
const MICROPHONE_SAMPLE_TIMEOUT_MS = 2000;

async function resumeAudio(audio: AudioContext, signal: AbortSignal, timeoutMessage: string): Promise<void> {
  // Autoplay policy can leave resume() pending until another user gesture.
  const running = audio.resume();
  let timer: ReturnType<typeof setTimeout>;
  let cancel: () => void;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutMessage)), AUDIO_RESUME_TIMEOUT_MS);
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    await Promise.race([running, deadline]);
  } finally {
    clearTimeout(timer!);
    signal.removeEventListener("abort", cancel!);
  }
}

export function browserMicrophone() {
  let generation = 0;
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  let worklet: AudioWorkletNode | null = null;
  let sampleDeadline: ReturnType<typeof setTimeout> | undefined;
  let resumeAttempt: AbortController | null = null;

  function stop(): void {
    generation++;
    clearTimeout(sampleDeadline);
    sampleDeadline = undefined;
    resumeAttempt?.abort();
    resumeAttempt = null;
    if (worklet) {
      worklet.port.onmessage = null;
      worklet.port.close();
      worklet.onprocessorerror = null;
      worklet.disconnect();
      worklet = null;
    }
    for (const track of stream?.getTracks() ?? []) {
      track.onended = null;
      track.stop();
    }
    stream = null;
    void context?.close().catch(() => {});
    context = null;
  }

  return {
    start(onSamples: (data: Float32Array) => void, onError: (reason: string) => void, onStarted: () => void): void {
      stop();
      const epoch = generation;
      const fail = (error: unknown) => {
        if (epoch !== generation) return;
        stop();
        onError(error instanceof Error ? error.message : String(error));
      };

      async function capture(): Promise<void> {
        if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === "undefined") {
          throw new Error("Microphone capture requires AudioWorklet support and a secure browser context.");
        }
        // Create and resume the context while the initiating gesture is still active.
        const audio = new AudioContext();
        context = audio;
        if (!audio.audioWorklet) throw new Error("AudioWorklet is unavailable in this browser context.");
        const resume = new AbortController();
        resumeAttempt = resume;
        const running = resumeAudio(audio, resume.signal,
          "Microphone audio could not start. Tap the microphone button to try again.");
        async function openMicrophone(): Promise<MediaStream | undefined> {
          let input: MediaStream;
          try {
            input = await navigator.mediaDevices.getUserMedia({
              audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
            });
          } catch (error) {
            throw new Error(microphoneAccessError(error));
          }
          if (epoch !== generation) {
            input.getTracks().forEach(track => track.stop());
            return;
          }
          stream = input;
          for (const track of input.getTracks()) {
            track.onended = () => fail(new Error("Microphone disconnected."));
          }
          return input;
        }
        const [input] = await Promise.all([
          openMicrophone(), running,
          Promise.resolve().then(() => audio.audioWorklet.addModule(microphoneWorkletUrl)),
        ]);
        if (epoch !== generation || !input) return;
        const [track] = input.getAudioTracks();
        if (!track || track.readyState === "ended") throw new Error("Microphone disconnected.");

        let started = false;
        const expectSamples = () => {
          clearTimeout(sampleDeadline);
          sampleDeadline = setTimeout(() => fail(new Error(track.muted
            ? "Microphone is muted. Unmute it and try again."
            : "Microphone stopped sending audio. Try again.")), MICROPHONE_SAMPLE_TIMEOUT_MS);
        };

        const node = new AudioWorkletNode(audio, "dimos-microphone", {
          channelCount: 1,
          channelCountMode: "explicit",
          outputChannelCount: [1],
        });
        worklet = node;
        node.onprocessorerror = () => fail(new Error("Microphone audio processing failed."));
        node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
          if (epoch !== generation || track.muted || !data.length) return;
          expectSamples();
          if (!started) {
            started = true;
            onStarted();
          }
          if (epoch === generation) onSamples(data);
        };
        audio.createMediaStreamSource(input).connect(node);
        // Keep the processor running. Its output is silent, so the mic is never monitored.
        node.connect(audio.destination);
        expectSamples();
      }

      void capture().catch(fail);
    },
    stop,
  };
}

export function browserSynthesis(session: ConstructorParameters<typeof ReplyPlayback>[0]): SynthesisPort {
  let context: AudioContext | null = null;
  let source: AudioBufferSourceNode | null = null;
  let resumeAttempt: AbortController | null = null;

  function stop(): void {
    resumeAttempt?.abort();
    resumeAttempt = null;
    if (source) {
      source.onended = null;
      source.stop();
      source = null;
    }
    void context?.close().catch(() => {});
    context = null;
  }

  const playback = new ReplyPlayback(session, {
    play(samples, done: (error?: string) => void) {
      const audio = new AudioContext();
      context = audio;
      try {
        const buffer = audio.createBuffer(1, samples.length, 24000);
        buffer.getChannelData(0).set(samples);
        const node = audio.createBufferSource();
        node.buffer = buffer;
        node.connect(audio.destination);
        node.onended = () => {
          if (node !== source) return;
          source = null;
          stop();
          done();
        };
        node.start();
        source = node;
        const resume = new AbortController();
        resumeAttempt = resume;
        const unavailable = "AI voice unavailable. See text reply.";
        void resumeAudio(audio, resume.signal, unavailable).catch(() => {
          if (context !== audio) return;
          stop();
          done(unavailable);
        });
      } catch (error) {
        stop();
        throw error;
      }
    },
    stop,
  });
  return {
    get isPlaying() { return source !== null && context?.state === "running"; },
    speak: (text, done, onReady) => playback.speak(text, done, onReady),
    stop: () => playback.stop(),
  };
}
