import { ReplyPlayback, type MicrophonePort } from "DimOSARClient.lspkg/Scripts/DimOSARClient/agent/AgentDraftSession";
import type { ARModuleSession } from "DimOSARClient.lspkg/Scripts/DimOSARClient/websocket/ARModuleSession";

const SAMPLE_RATE = 24000;

export class SpecsMicrophone implements MicrophonePort {
  private readonly input: MicrophoneAudioProvider;
  private receive: ((samples: Float32Array) => void) | null = null;
  private failure: ((reason: string) => void) | null = null;
  private onFirstFrame: (() => void) | null = null;
  private lastFrame = 0;
  private buffer = new Float32Array(0);

  constructor(track: AudioTrackAsset) {
    this.input = track.control as MicrophoneAudioProvider;
  }

  start(samples: (data: Float32Array) => void, error: (reason: string) => void, started: () => void): void {
    this.stop();
    try {
      this.input.sampleRate = SAMPLE_RATE;
      this.input.start();
      this.receive = samples;
      this.failure = error;
      this.buffer = new Float32Array(this.input.maxFrameSize);
      this.lastFrame = getTime();
      this.onFirstFrame = started;
    } catch (reason) { this.stop(); error(String(reason)); }
  }

  tick(): void {
    if (!this.receive) return;
    try {
      const count = this.input.getAudioFrame(this.buffer).x;
      if (count > 0) {
        this.lastFrame = getTime();
        const started = this.onFirstFrame;
        this.onFirstFrame = null;
        started?.();
        this.receive?.(this.buffer.slice(0, count));
      } else if (getTime() - this.lastFrame > 4) {
        throw new Error("No microphone frames. Check microphone permission and retry");
      }
    } catch (reason) {
      const error = this.failure;
      this.stop();
      error?.(String(reason));
    }
  }

  stop(): void {
    if (!this.receive) return;
    this.receive = this.failure = this.onFirstFrame = null;
    this.input.stop();
  }
}

/** Feed only a short lead into Lens so interrupting a reply stops queued audio promptly. */
export class SpecsTextToSpeech {
  private readonly playback: ReplyPlayback;
  private readonly provider: AudioOutputProvider;
  private samples: Float32Array | null = null;
  private offset = 0;
  private started = 0;
  private done: ((error?: string) => void) | null = null;

  constructor(session: Pick<ARModuleSession, "replyAudio">, private readonly audio: AudioComponent, output: AudioTrackAsset) {
    this.provider = output.control as AudioOutputProvider;
    this.provider.sampleRate = SAMPLE_RATE;
    this.audio.audioTrack = output;
    this.playback = new ReplyPlayback(session, {
      play: (samples, done) => {
        this.audio.play(1);
        this.samples = samples;
        this.offset = 0;
        this.done = done;
        this.started = getTime();
        this.tick();
      },
      stop: () => this.clear(),
    });
  }

  get isPlaying(): boolean { return this.samples !== null; }
  speak(text: string, done: (error?: string) => void): void { this.playback.speak(text, done); }
  stop(): void { this.playback.stop(); }

  private clear(): void {
    const playing = this.isPlaying;
    this.samples = this.done = null;
    if (playing) this.audio.stop(false);
  }

  tick(): void {
    if (!this.samples) return;
    const elapsed = Math.floor((getTime() - this.started) * SAMPLE_RATE);
    const done = this.done;
    try {
      if (elapsed >= this.samples.length) { this.clear(); done?.(); return; }
      const end = Math.min(this.samples.length, elapsed + SAMPLE_RATE / 10);
      while (this.offset < end) {
        const size = Math.min(end - this.offset, this.provider.maxFrameSize || 1200);
        const frame = this.samples.subarray(this.offset, this.offset + size);
        this.provider.enqueueAudioFrame(frame, new vec3(size, 1, 1));
        this.offset += size;
      }
    } catch { this.clear(); done?.("AI voice unavailable. See text reply."); }
  }
}
