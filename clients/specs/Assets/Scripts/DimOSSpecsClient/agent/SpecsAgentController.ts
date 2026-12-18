import { AgentDraftSession, StreamingRecognition, type AgentDraftSnapshot, type SynthesisPort } from "DimOSARClient.lspkg/Scripts/DimOSARClient/agent/AgentDraftSession";
import { requestUserMessage } from "DimOSARClient.lspkg/Scripts/DimOSARClient/agent/AgentTransport";
import type { ARModuleSession } from "DimOSARClient.lspkg/Scripts/DimOSARClient/websocket/ARModuleSession";
import type { OperatingMode } from "../presentation/UIPresentationState";
import { SpecsMicrophone } from "./SpecsSpeechAdapters";

export interface AgentSpeechControllerDeps {
  microphone: AudioTrackAsset;
  emergencyStop: () => boolean;
  session: Pick<ARModuleSession, "view" | "sendText" | "openSpeech">;
  tts: SynthesisPort & { tick(): void };
  getOperatingMode: () => OperatingMode;
  isSelected: () => boolean;
  isSetupCompleted: () => boolean;
}

/** Native speech is an adapter; draft, recording and submission belong to ClientCore. */
export class SpecsAgentController {
  readonly draft: AgentDraftSession;
  private readonly microphone: SpecsMicrophone;
  private bound = false;
  private testing = false;
  private level = 0;
  private testError: string | null = null;

  constructor(private readonly deps: AgentSpeechControllerDeps) {
    this.microphone = new SpecsMicrophone(deps.microphone);
    this.draft = new AgentDraftSession({
      trace: ({ stage, atS, elapsedS }) => print(`Agent voice ${stage} at ${atS.toFixed(3)}s (+${elapsedS.toFixed(3)}s)`),
      recognition: new StreamingRecognition(deps.session, this.microphone),
      emergencyStop: deps.emergencyStop,
      synthesis: deps.tts,
      send: text => requestUserMessage(deps.session, text),
      isSelected: deps.isSelected,
    });
  }

  get asrRunning(): boolean { return this.draft.isListening(); }
  snapshot(): AgentDraftSnapshot {
    const speech = this.draft.snapshot();
    if (!this.testing && !this.testError) return speech;
    return { ...speech, status: this.testing ? "Listening" : "Off", error: this.testError };
  }
  get microphoneLevel(): number | null { return this.testing ? this.level : null; }
  bind(): void { this.bound = true; this.syncEnabled(); }
  beginRecording(): boolean {
    this.syncEnabled();
    if (!this.bound || !this.deps.isSetupCompleted() || this.deps.getOperatingMode() !== "agent") return false;
    const view = this.deps.session.view();
    if (view.state?.safety?.stopped) return false;
    if (view.capabilities?.agent.available) return this.draft.beginRecording();

    // A held preview measures the local input only. Never open a speech stream here.
    this.testing = true;
    this.level = 0;
    this.testError = null;
    this.microphone.start(samples => {
      let peak = 0;
      for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
      this.level = Math.max(peak, this.level * 0.9);
    }, reason => {
      this.testing = false;
      this.testError = reason;
    }, () => {});
    return this.testing;
  }
  private stopTest(): void {
    this.testError = null;
    if (!this.testing) return;
    this.testing = false;
    this.microphone.stop();
  }
  endRecording(cancel = false): void { this.stopTest(); this.draft.endRecording(cancel); }
  setDraft(text: string): void { this.draft.setDraft(text); }
  submit(): boolean { return this.draft.submitTyped(this.draft.snapshot().prompt); }
  interrupt(): void { this.stopTest(); this.draft.interrupt(); }
  reset(): void { this.stopTest(); this.draft.reset(); }
  dispose(): void { this.bound = false; this.stopTest(); this.draft.stop(); }
  tick(): void { this.syncEnabled(); this.microphone.tick(); this.deps.tts.tick(); }

  syncEnabled(): void {
    if (!this.bound) return;
    const view = this.deps.session.view();
    const setup = this.deps.isSetupCompleted(), mode = this.deps.getOperatingMode();
    if (!setup || mode !== "agent" || view.capabilities?.agent.available || view.state?.safety?.stopped) this.stopTest();
    this.draft.tickSession(getTime(), view, setup, mode);
  }
}
