import { containsSpokenStop } from "../ClientContracts";
import type { ARModuleSession, ARModuleSessionState } from "../websocket/ARModuleSession";
import { isAgentEnabled, type OperatingMode } from "../presentation/ControlPanelPresentation";

export type AgentResponseSeverity = "ok" | "warn" | "error";

const ERROR_SUBSTRINGS: readonly string[] = [
  "id is blank",
  "id is too long",
  "unknown marker id",
  "No client pose",
  "No AR client connected",
];

const WARN_SUBSTRINGS: readonly string[] = ["Navigation cancelled"];

export function classifyAgentResponseText(text: string): AgentResponseSeverity {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return "ok";
  }
  for (const needle of ERROR_SUBSTRINGS) {
    if (trimmed.includes(needle)) {
      return "error";
    }
  }
  for (const needle of WARN_SUBSTRINGS) {
    if (trimmed.includes(needle)) {
      return "warn";
    }
  }
  return "ok";
}

export interface RecognitionPort {
  readonly finishTimeoutS?: number;
  start(onText: (text: string, final: boolean, boundary?: boolean) => void, onError: (reason: string) => void, onEnd: () => void, onStarted: () => void, onVoice?: () => void): void;
  stop(): void;
  finish?(): void;
}
export interface SynthesisPort {
  readonly isPlaying?: boolean;
  speak(text: string, onEnd: (error?: string) => void): void;
  stop(): void;
}
/** Hosts only play PCM. Obsolete audio must never restart an interrupted reply. */
export class ReplyPlayback implements SynthesisPort {
  private generation = 0;
  constructor(private readonly session: { replyAudio(text: string): Promise<Float32Array> },
    private readonly player: { play(samples: Float32Array, done: (error?: string) => void): void; stop(): void }) {}
  speak(text: string, onEnd: (error?: string) => void): void {
    this.stop();
    const id = this.generation;
    void this.session.replyAudio(text).then(samples => {
      if (id === this.generation) {
        this.player.play(samples, error => {
          if (id === this.generation) onEnd(error);
        });
      }
    }).catch(() => {
      if (id === this.generation) onEnd("AI voice unavailable. See text reply.");
    });
  }
  stop(): void { this.generation++; this.player.stop(); }
}

export type AgentLabel = "Agent idle" | "Agent listening" | "Agent thinking" | "Agent responding";
type CaptureStatus = "Starting microphone…" | "Listening" | "Transcribing…";

export interface AgentDraftSnapshot {
  captureStatus?: CaptureStatus | null;
  pendingOutput?: string;
  status: "Off" | "Ready" | "Starting microphone…" | "Listening" | "Transcribing…" | "Thinking" | "Responding" | "Type a message";
  prompt: string;
  response: string;
  severity: AgentResponseSeverity;
  error: string | null;
  recognitionAvailable: boolean;
  retryMicrophone?: boolean;
}

const SPEECH_PAUSE_S = 1;

const STOP_FAILED = "Stop request failed. Use the physical stop.";

/** Manual dictation edits a draft. Selected speech owns a separate utterance. */
export class AgentDraftSession {
  private automatic = false;
  private utterance = "";
  private pauseAt = Infinity;
  private failed = false;
  private stopped = false;
  private enabled = false;
  private recognizing = false;
  private starting = false;
  private holding = false;
  private flushing = false;
  private finishUntil = 0;
  private speaking = false;
  private audioEnabled = true;
  private epoch = 0;
  private synthesisGeneration = 0;
  private delivery: ARModuleSessionState["agentDelivery"] = null;
  private deliveryRevision: number | undefined;
  private lastDelivery: ARModuleSessionState["agentDelivery"];
  private pending: "sending" | "queued" | "accepted" | null = null;
  private pendingSince = 0;
  private acceptedAfterReply: number | undefined;
  private acceptedBeforeIdle: number | undefined;
  private now = 0;
  private restartAt = 0;
  private confirmedDraft = "";
  private originalDraft = "";
  private lastResponse: string | null = null;
  private lastResponseRevision: number | null = null;
  private snapshotValue: Omit<AgentDraftSnapshot, "status" | "captureStatus" | "pendingOutput">;

  constructor(private readonly deps: {
    recognition: RecognitionPort | null;
    synthesis: SynthesisPort | null;
    send: (text: string) => void;
    isSelected: () => boolean;
    emergencyStop?: () => boolean | void;
  }) {
    this.snapshotValue = { prompt: "", response: "", severity: "ok", error: null, recognitionAvailable: deps.recognition !== null };
  }

  snapshot(): Readonly<AgentDraftSnapshot> {
    const captureStatus = this.captureStatus();
    const pendingOutput = this.pending
      ? "Thinking" + ".".repeat(1 + Math.floor(Math.max(0, this.now - this.pendingSince) * 2) % 3)
      : undefined;
    const deliveryError = this.delivery === "rejected" ? "Agent could not accept this prompt."
      : this.pending === "queued" ? "Waiting for the current turn…" : null;
    return { ...this.snapshotValue, captureStatus, pendingOutput, retryMicrophone: this.failed,
      error: this.snapshotValue.error ?? deliveryError,
      prompt: this.automatic ? this.utterance : this.snapshotValue.prompt, status: this.status(captureStatus) };
  }

  private captureStatus(): CaptureStatus | null {
    return this.flushing ? "Transcribing…" : this.recognizing ? "Listening" : this.starting ? "Starting microphone…" : null;
  }

  private status(captureStatus: CaptureStatus | null): AgentDraftSnapshot["status"] {
    if (!this.enabled) return "Off";
    if (this.isPlaying()) return "Responding";
    if (this.pending) return "Thinking";
    return captureStatus ?? (this.snapshotValue.recognitionAvailable ? "Ready" : "Type a message");
  }

  agentLabel(mode: OperatingMode): AgentLabel | null {
    if (mode !== "agent") return null;
    switch (this.status(this.captureStatus())) {
      case "Responding": return "Agent responding";
      case "Thinking": return "Agent thinking";
      case "Listening": return "Agent listening";
      default: return "Agent idle";
    }
  }

  private stopSynthesis(): void {
    this.synthesisGeneration++;
    this.speaking = false;
    this.deps.synthesis?.stop();
  }
  isListening(): boolean { return this.recognizing; }
  setAudioEnabled(enabled: boolean): void {
    this.audioEnabled = enabled;
    if (!enabled && this.speaking) this.stopSynthesis();
  }
  isSpeaking(): boolean { return this.speaking; }
  isPlaying(): boolean { return this.audioEnabled && (this.deps.synthesis?.isPlaying ?? this.speaking); }
  retry(): void { this.failed = false; }
  isRecording(): boolean { return this.holding; }
  setDraft(text: string): void { this.snapshotValue.prompt = text.slice(0, 2000); }

  beginRecording(): boolean {
    if (!this.enabled || this.stopped || this.holding || this.flushing || !this.snapshotValue.recognitionAvailable) return false;
    if (this.deps.isSelected()) return false;
    this.startCapture(false);
    return true;
  }

  private startCapture(automatic: boolean): void {
    this.automatic = automatic;
    this.pauseAt = Infinity;
    if (!automatic) this.stopSynthesis();
    this.holding = true;
    this.originalDraft = this.confirmedDraft = this.snapshot().prompt;
    if (!automatic || this.snapshotValue.error !== STOP_FAILED) this.snapshotValue.error = null;
    this.listen();
  }

  endRecording(cancel = false): void {
    if (this.automatic && !cancel) return;
    this.finishCapture(cancel);
  }

  private finishCapture(cancel: boolean): void {
    if (this.flushing && !cancel) return;
    if (!this.holding && !this.starting && !this.recognizing && !this.flushing) return;
    this.holding = false;
    if (!cancel && this.recognizing && this.deps.recognition?.finish) {
      this.recognizing = false;
      this.flushing = true;
      this.finishUntil = this.now + (this.deps.recognition.finishTimeoutS ?? 1.5);
      try { this.deps.recognition.finish(); return; } catch { /* Keep the last interim draft. */ }
    }
    this.flushing = false;
    this.haltRecognition();
    this.automatic = false;
    this.clearUtterance();
  }

  private clearUtterance(): void {
    this.utterance = this.confirmedDraft = "";
    this.pauseAt = Infinity;
  }

  private submitUtterance(): void {
    const text = this.utterance.trim();
    this.clearUtterance();
    if (text && this.enabled && !this.stopped && this.deps.isSelected()) this.send(text);
  }

  private voiceActivity(): void {
    if (this.speaking) this.stopSynthesis();
    this.pauseAt = this.now + SPEECH_PAUSE_S;
  }

  interrupt(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clearPending();
    this.delivery = null;
    this.endRecording(true);
    this.stopSynthesis();
  }

  tick(now: number, enabled: boolean, response: string | null, idle: boolean, responseRevision?: number, idleRevision?: number): void {
    this.now = now;
    if (!enabled) {
      if (this.enabled || this.stopped) this.stop();
      this.lastResponse = response;
      this.lastResponseRevision = responseRevision ?? null;
      return;
    }
    this.enabled = true;
    const selected = this.deps.isSelected();
    if (!selected) this.failed = false;
    if ((this.holding || this.flushing) && selected !== this.automatic) this.endRecording(true);
    if (this.flushing && now >= this.finishUntil) this.endRecording(true);
    const newResponse = responseRevision === undefined
      ? response !== null && response !== this.lastResponse : responseRevision !== this.lastResponseRevision;
    if (newResponse) {
      this.lastResponse = response;
      this.lastResponseRevision = responseRevision ?? null;
    }
    if (response && newResponse) {
      if (this.pending === "accepted" && responseRevision !== undefined &&
          this.acceptedAfterReply !== undefined && responseRevision > this.acceptedAfterReply) this.clearPending();
      this.snapshotValue.response = response;
      this.snapshotValue.severity = classifyAgentResponseText(response);
      if (this.audioEnabled && this.deps.synthesis && !this.stopped && (!this.holding || this.automatic && this.pauseAt === Infinity) && !this.flushing) {
        this.speaking = true;
        const generation = ++this.synthesisGeneration;
        try {
          this.deps.synthesis.speak(response, error => {
            if (generation !== this.synthesisGeneration) return;
            this.speaking = false;
            if (error) this.snapshotValue.error = error;
          });
        } catch {
          this.speaking = false;
          this.snapshotValue.error = "AI voice unavailable. See text reply.";
        }
      }
    }
    // The busy snapshot can be coalesced away before this turn finishes.
    if (this.pending === "accepted" && idle && idleRevision !== undefined &&
        this.acceptedBeforeIdle !== undefined && idleRevision > this.acceptedBeforeIdle) this.clearPending();
    if (this.automatic && now >= this.pauseAt && this.utterance === this.confirmedDraft) {
      this.submitUtterance();
    }
    if (selected && !this.stopped && !this.failed && !this.holding && !this.flushing &&
        this.deps.recognition && now >= this.restartAt) {
      this.startCapture(true);
    } else if (this.holding && !this.recognizing && !this.starting && now >= this.restartAt) {
      if (!this.automatic) this.confirmedDraft = this.snapshotValue.prompt;
      this.listen();
    }
  }

  tickSession(now: number, view: ARModuleSessionState, setupCompleted: boolean, mode: OperatingMode): void {
    if (view.agentDeliveryRevision !== this.deliveryRevision ||
        (view.agentDeliveryRevision === undefined && view.agentDelivery !== this.lastDelivery)) {
      this.deliveryRevision = view.agentDeliveryRevision;
      this.lastDelivery = view.agentDelivery;
      if (this.pending && view.agentDelivery) {
        this.delivery = view.agentDelivery;
        if (this.delivery === "rejected") this.clearPending();
        else {
          this.pending = this.delivery;
          this.acceptedAfterReply = this.delivery === "accepted" ? view.agentDeliveryMessageRevision : undefined;
          this.acceptedBeforeIdle = this.delivery === "accepted" ? view.agentDeliveryIdleRevision : undefined;
        }
      }
    }
    this.tick(now, isAgentEnabled(view, setupCompleted, mode), view.agentMessage,
      view.state?.agent.idle ?? true, view.agentMessageRevision, view.agentIdleRevision);
  }

  submitTyped(text: string): boolean {
    if (!this.enabled || this.stopped || this.holding || this.flushing || !text.trim()) return false;
    if (!this.send(text.trim())) return false;
    this.setDraft("");
    return true;
  }

  private send(text: string): boolean {
    try {
      this.deps.send(text);
      this.snapshotValue.error = null;
      if (!this.pending) this.pendingSince = this.now;
      this.pending = "sending";
      this.delivery = null;
      this.acceptedAfterReply = undefined;
      this.acceptedBeforeIdle = undefined;
      return true;
    } catch (error) { this.snapshotValue.error = String(error); return false; }
  }

  reset(): void {
    this.stop();
    this.snapshotValue.prompt = this.snapshotValue.response = "";
    this.lastResponse = null;
    this.lastResponseRevision = null;
    this.snapshotValue.error = null;
    this.snapshotValue.severity = "ok";
    this.delivery = null;
  }

  stop(): void {
    this.enabled = false;
    this.failed = this.stopped = false;
    this.restartAt = 0;
    this.endRecording(true);
    this.stopSynthesis();
    this.clearPending();
    this.delivery = null;
  }

  private clearPending(): void {
    this.pending = null;
    this.acceptedAfterReply = undefined;
    this.acceptedBeforeIdle = undefined;
  }

  private haltRecognition(): void {
    this.epoch++;
    this.recognizing = this.starting = false;
    this.deps.recognition?.stop();
  }

  private listen(): void {
    const epoch = ++this.epoch;
    this.starting = true;
    const fail = (reason: string) => {
      if (epoch !== this.epoch) return;
      this.failed = this.automatic;
      this.snapshotValue.error = `Speech unavailable: ${reason}.`;
      // Permissions and capture devices can change without reloading the app.
      // Keep the next deliberate recording attempt available.
      this.endRecording(true);
    };
    try {
      this.deps.recognition?.start((text, final, boundary) => {
        if (!this.enabled || (!this.holding && !this.flushing) || epoch !== this.epoch) return;
        if (this.automatic && !this.deps.isSelected()) return;
        if (this.deps.emergencyStop && containsSpokenStop(text)) {
          if (!this.automatic) this.setDraft(this.originalDraft);
          let requested = false;
          try { requested = this.deps.emergencyStop() !== false; }
          finally {
            if (requested) this.interrupt();
            else {
              this.endRecording(true);
              this.stopSynthesis();
              this.snapshotValue.error = STOP_FAILED;
            }
          }
          return;
        }
        const prompt = [this.confirmedDraft, text.trim()].filter(Boolean).join(" ");
        if (this.automatic) {
          this.utterance = prompt.slice(0, 2000);
          if (text.trim()) this.voiceActivity();
        } else this.setDraft(prompt);
        if (final) this.confirmedDraft = this.snapshot().prompt;
        if (this.automatic && final && boundary) this.submitUtterance();
      }, fail, () => {
        if (epoch !== this.epoch) return;
        this.epoch++;
        this.recognizing = this.starting = false;
        if (this.flushing) {
          this.flushing = false;
          this.clearUtterance();
        }
        if (this.automatic) this.utterance = this.confirmedDraft;
        this.restartAt = this.now + 0.35;
      }, () => {
        if (!this.holding || epoch !== this.epoch) return;
        this.starting = false;
        this.recognizing = true;
      }, this.automatic ? () => {
        if (epoch === this.epoch && this.holding && this.deps.isSelected()) this.voiceActivity();
      } : undefined);
    } catch (error) { fail(String(error)); }
  }
}

export interface MicrophonePort {
  start(samples: (data: Float32Array) => void, error: (reason: string) => void, started: () => void): void;
  stop(): void;
}

/** One persistent transcription socket for manual or hands-free 24 kHz mono capture.
 * Measure silence in samples so rendering and delayed transcripts cannot split a turn.
 */
export class StreamingRecognition implements RecognitionPort {
  readonly finishTimeoutS = 20;
  private generation = 0;
  private stream: ReturnType<ARModuleSession["openSpeech"]> | null = null;
  private release: (() => void) | null = null;

  constructor(private readonly session: Pick<ARModuleSession, "openSpeech">,
    private readonly mic: MicrophonePort) {}

  stop(): void {
    this.generation++;
    this.release = null;
    const stream = this.stream;
    this.stream = null;
    try { stream?.cancel(); } finally { this.mic.stop(); }
  }

  finish(): void { this.release?.(); }

  start(onText: Parameters<RecognitionPort["start"]>[0], onError: (reason: string) => void,
    onEnd: () => void, onStarted: () => void, onVoice?: () => void): void {
    this.stop();
    const id = this.generation;
    let ready = false, released = false;
    let speaking = false, silence = 0, loud = 0, samples = 0;
    const preRoll: Float32Array[] = [];
    let retained = 0;
    const pending: (Float32Array | null)[] = [];
    let bufferedSamples = 0;
    const fail = (reason: string) => {
      if (this.generation !== id) return;
      this.stop();
      onError(reason);
    };
    const write = (block: Float32Array | null) => {
      if (this.generation !== id) return;
      if (!ready) {
        bufferedSamples += block?.length ?? 0;
        if (bufferedSamples > 6 * 24000) { fail("Speech connection is taking too long"); return; }
        pending.push(block);
        return;
      }
      try {
        if (block) this.stream?.append(block);
        else this.stream?.commit();
      } catch (error) { fail(String(error)); }
    };
    this.stream = this.session.openSpeech(result => {
      if (this.generation !== id) return;
      if (result.status === "rejected") { fail(result.message ?? "Transcription unavailable"); return; }
      if (result.status === "ready") {
        ready = true;
        for (const block of pending) write(block);
        pending.length = 0;
        return;
      }
      const final = result.status === "completed";
      onText(result.text ?? "", final, final && !!onVoice);
      if (released && final && this.generation === id) { this.stop(); onEnd(); }
    });
    this.release = () => {
      if (released) return;
      released = true;
      this.mic.stop();
      if (samples < 2400) { this.stop(); onEnd(); return; }
      write(null);
    };
    this.mic.start(block => {
      if (id !== this.generation || released || !block.length) return;
      if (!onVoice) { samples += block.length; write(block); return; }
      let energy = 0;
      for (let i = 0; i < block.length; i++) energy += block[i] * block[i];
      const voiced = energy / block.length > 0.000144;
      loud = voiced ? loud + block.length : 0;
      if (!speaking) {
        preRoll.push(block);
        retained += block.length;
        while (preRoll.length > 1 && retained - preRoll[0].length >= 7200) retained -= preRoll.shift()!.length;
        if (loud < 2400) return;
        speaking = true;
        for (const data of preRoll) write(data);
        preRoll.length = retained = 0;
      } else write(block);
      if (voiced) { onVoice(); silence = 0; }
      else silence += block.length;
      if (silence >= 24000) {
        write(null);
        speaking = false;
        silence = 0;
      }
    }, fail, () => { if (id === this.generation) onStarted(); });
  }
}
