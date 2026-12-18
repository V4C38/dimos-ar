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

type RecognitionStage = "transcription-ready" | "utterance-committed";
export type AgentVoiceDiagnostic = {
  stage: RecognitionStage | "capture-start" | "microphone-ready" | "capture-error" |
    "capture-retry" | "transcript-final" | "prompt-sent" | "reply-received" |
    "reply-audio-request" | "reply-audio-ready" | "reply-audio-ended" | "barge-in";
  atS: number;
  elapsedS: number;
  reason?: string;
};

export interface RecognitionPort {
  readonly finishTimeoutS?: number;
  start(onText: (text: string, final: boolean, boundary?: boolean) => void, onError: (reason: string) => void, onEnd: () => void, onStarted: () => void, onVoice?: () => void, onStage?: (stage: RecognitionStage) => void): void;
  stop(): void;
  finish?(): void;
}
export interface SynthesisPort {
  readonly isPlaying?: boolean;
  speak(text: string, onEnd: (error?: string) => void, onReady?: () => void): void;
  stop(): void;
}
/** Hosts only play PCM. Obsolete audio must never restart an interrupted reply. */
export class ReplyPlayback implements SynthesisPort {
  private generation = 0;
  constructor(private readonly session: Pick<ARModuleSession, "replyAudio" | "cancelReplyAudio">,
    private readonly player: { play(samples: Float32Array, done: (error?: string) => void): void; stop(): void }) {}
  speak(text: string, onEnd: (error?: string) => void, onReady?: () => void): void {
    this.stop();
    const id = this.generation;
    void this.session.replyAudio(text).then(samples => {
      if (id === this.generation) {
        onReady?.();
        this.player.play(samples, error => {
          if (id === this.generation) onEnd(error);
        });
      }
    }).catch(() => {
      if (id === this.generation) onEnd("AI voice unavailable. See text reply.");
    });
  }
  stop(): void {
    this.generation++;
    this.player.stop();
    this.session.cancelReplyAudio();
  }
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
const ECHO_TAIL_S = 1;
const CAPTURE_RETRY_DELAYS_S = [0.5, 1, 2];

function permissionDenied(reason: string): boolean {
  return /permission|denied|not.?allowed|security|allow microphone access|project access/i.test(reason);
}

function transientCaptureError(reason: string): boolean {
  return /network|disconnect|congest|audio connection unavailable|audio backed up|timed? ?out|taking too long|temporar|no-speech|audio.?capture|notreadable/i.test(reason);
}

function speechWords(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

const STOP_FAILED = "Stop request failed. Use the physical stop.";

/** Manual dictation edits a draft. Selected speech owns a separate utterance. */
export class AgentDraftSession {
  private automatic = false;
  private utterance = "";
  private pauseAt = Infinity;
  private captureFailure: "permission" | "other" | null = null;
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
  private retryCount = 0;
  private captureStartedAt = 0;
  private promptSentAt: number | undefined;
  private replyAudioStartedAt = 0;
  private deferredReply: string | null = null;
  private replyWords = "";
  private echoUntil = 0;
  private utteranceEcho = "";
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
    trace?: (event: AgentVoiceDiagnostic) => void;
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
    return { ...this.snapshotValue, captureStatus, pendingOutput, retryMicrophone: this.captureFailure !== null,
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

  private trace(stage: AgentVoiceDiagnostic["stage"], since: number, reason?: string): void {
    this.deps.trace?.({ stage, atS: this.now, elapsedS: Math.max(0, this.now - since), reason });
  }

  private stopSynthesis(): void {
    if (this.speaking) this.echoUntil = this.now + ECHO_TAIL_S;
    this.synthesisGeneration++;
    this.speaking = false;
    this.deps.synthesis?.stop();
  }
  isListening(): boolean { return this.recognizing; }
  setAudioEnabled(enabled: boolean): void {
    this.audioEnabled = enabled;
    if (!enabled) {
      this.deferredReply = null;
      if (this.speaking) this.stopSynthesis();
    }
  }
  isSpeaking(): boolean { return this.speaking; }
  isPlaying(): boolean { return this.audioEnabled && (this.deps.synthesis?.isPlaying ?? this.speaking); }
  retry(): void {
    this.captureFailure = null;
    this.retryCount = 0;
    this.restartAt = 0;
  }
  isRecording(): boolean { return this.holding; }
  setDraft(text: string): void { this.snapshotValue.prompt = text.slice(0, 2000); }

  beginRecording(): boolean {
    if (!this.enabled || this.stopped || this.holding || this.flushing || !this.snapshotValue.recognitionAvailable) return false;
    if (this.deps.isSelected()) return false;
    this.retry();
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
    this.utteranceEcho = "";
  }

  private submitUtterance(): void {
    const text = this.utterance.trim();
    this.clearUtterance();
    if (text && this.enabled && !this.stopped && this.deps.isSelected()) this.send(text);
  }

  private voiceActivity(): void {
    // Acoustic activity can extend an utterance, but only recognized speech can interrupt a reply.
    if (this.speaking || this.now < this.echoUntil) this.utteranceEcho = this.replyWords;
    if (this.utterance) this.pauseAt = this.now + SPEECH_PAUSE_S;
  }

  private acceptAutomaticText(text: string, final: boolean): boolean {
    const words = speechWords(text);
    const echo = this.speaking || this.now < this.echoUntil ? this.replyWords : this.utteranceEcho;
    if (echo && words && ` ${echo} `.includes(` ${words} `)) {
      this.utteranceEcho = echo;
      return false;
    }
    if (this.speaking && words) {
      if (!final && !words.includes(" ")) return false;
      this.trace("barge-in", this.replyAudioStartedAt);
      this.stopSynthesis();
    }
    return true;
  }

  private captureBlocksReply(): boolean {
    return this.flushing || (this.holding && (!this.automatic || !!this.utterance));
  }

  private playReply(response: string): void {
    const synthesis = this.deps.synthesis;
    if (!this.audioEnabled || !synthesis || this.stopped) return;
    this.speaking = true;
    this.replyWords = speechWords(response);
    this.replyAudioStartedAt = this.now;
    const generation = ++this.synthesisGeneration;
    const onEnd = (error?: string) => {
      if (generation !== this.synthesisGeneration) return;
      this.speaking = false;
      this.echoUntil = this.now + ECHO_TAIL_S;
      this.trace("reply-audio-ended", this.replyAudioStartedAt, error);
      if (error) this.snapshotValue.error = error;
    };
    this.trace("reply-audio-request", this.replyAudioStartedAt);
    try {
      synthesis.speak(response, onEnd, () => {
        if (generation === this.synthesisGeneration) this.trace("reply-audio-ready", this.replyAudioStartedAt);
      });
    } catch {
      onEnd("AI voice unavailable. See text reply.");
    }
  }

  interrupt(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.deferredReply = null;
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
    if (!selected && this.captureFailure !== "permission" && (this.captureFailure || this.retryCount)) this.retry();
    if ((this.holding || this.flushing) && selected !== this.automatic) this.endRecording(true);
    if (this.flushing && now >= this.finishUntil) {
      this.setDraft(this.confirmedDraft);
      this.endRecording(true);
    }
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
      this.trace("reply-received", this.promptSentAt ?? now);
      if (this.captureBlocksReply() || this.deferredReply) {
        if (this.audioEnabled && this.deps.synthesis && !this.stopped) this.deferredReply = response;
      } else {
        this.playReply(response);
      }
    }
    // The busy snapshot can be coalesced away before this turn finishes.
    if (this.pending === "accepted" && idle && idleRevision !== undefined &&
        this.acceptedBeforeIdle !== undefined && idleRevision > this.acceptedBeforeIdle) this.clearPending();
    if (this.automatic && now >= this.pauseAt && this.utterance === this.confirmedDraft) {
      this.submitUtterance();
    }
    if (!this.captureBlocksReply() && !this.speaking) {
      const reply = this.deferredReply;
      this.deferredReply = null;
      if (reply) this.playReply(reply);
    }
    if (selected && !this.stopped && !this.captureFailure && !this.holding && !this.flushing &&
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
    const authority = view.interaction?.authority;
    if (mode === "agent" && (authority?.kind === "live" || authority?.kind === "joystick")) {
      // Navigation takeover retires the previous turn, including late audio, while capture stays live.
      if (this.speaking) this.stopSynthesis();
      this.deferredReply = null;
      this.clearPending();
      this.lastResponse = view.agentMessage;
      this.lastResponseRevision = view.agentMessageRevision;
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
      this.deferredReply = null;
      this.promptSentAt = this.now;
      this.trace("prompt-sent", this.now);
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
    this.stopped = false;
    if (this.captureFailure !== "permission") this.retry();
    this.deferredReply = null;
    this.replyWords = "";
    this.echoUntil = 0;
    this.promptSentAt = undefined;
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
    this.captureStartedAt = this.now;
    this.trace("capture-start", this.captureStartedAt);
    const commits: number[] = [];
    const fail = (reason: string) => {
      if (epoch !== this.epoch) return;
      const automatic = this.automatic;
      const delay = CAPTURE_RETRY_DELAYS_S[this.retryCount];
      this.trace("capture-error", this.captureStartedAt, reason);
      if (!automatic) this.setDraft(this.confirmedDraft);
      this.endRecording(true);
      this.snapshotValue.error = `Speech unavailable: ${reason}${reason.endsWith(".") ? "" : "."}`;
      if (permissionDenied(reason)) {
        this.captureFailure = "permission";
      } else if (automatic && delay !== undefined && transientCaptureError(reason)) {
        this.retryCount++;
        this.restartAt = this.now + delay;
        this.trace("capture-retry", this.captureStartedAt, reason);
      } else if (automatic) {
        this.captureFailure = "other";
      }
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
        if (final) this.trace("transcript-final", commits.shift() ?? this.captureStartedAt);
        if (this.automatic && !this.acceptAutomaticText(text, final)) {
          if (final && boundary) this.clearUtterance();
          return;
        }
        if (final && text.trim()) this.retryCount = 0;
        const prompt = [this.confirmedDraft, text.trim()].filter(Boolean).join(" ");
        if (this.automatic) {
          this.utterance = prompt.slice(0, 2000);
          if (text.trim()) this.pauseAt = this.now + SPEECH_PAUSE_S;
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
        if (this.automatic) this.clearUtterance();
        this.restartAt = this.now + 0.35;
      }, () => {
        if (!this.holding || epoch !== this.epoch) return;
        this.starting = false;
        this.recognizing = true;
        this.trace("microphone-ready", this.captureStartedAt);
      }, this.automatic ? () => {
        if (epoch === this.epoch && this.holding && this.deps.isSelected()) this.voiceActivity();
      } : undefined, stage => {
        if (epoch !== this.epoch) return;
        if (stage === "utterance-committed") commits.push(this.now);
        this.trace(stage, this.captureStartedAt);
      });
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
    onEnd: () => void, onStarted: () => void, onVoice?: () => void, onStage?: (stage: RecognitionStage) => void): void {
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
        else {
          this.stream?.commit();
          if (id === this.generation) onStage?.("utterance-committed");
        }
      } catch (error) { fail(String(error)); }
    };
    this.stream = this.session.openSpeech(result => {
      if (this.generation !== id) return;
      if (result.status === "rejected") { fail(result.message ?? "Transcription unavailable"); return; }
      if (result.status === "ready") {
        ready = true;
        onStage?.("transcription-ready");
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
