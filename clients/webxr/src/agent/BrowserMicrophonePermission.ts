export type MicrophonePermission = "needed" | "requesting" | "granted" | "unsupported";

export function microphoneAccessError(error: unknown): string {
  const name = typeof error === "object" && error !== null && "name" in error ? error.name : undefined;
  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return "Allow microphone access in browser and headset settings, then try again.";
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "Connect or enable a microphone, then try again.";
    case "NotReadableError":
    case "TrackStartError":
      return "Check that the microphone is connected and close other apps using it, then try again.";
    default:
      return "Could not open the microphone. Check your microphone settings and try again.";
  }
}

/** Checks microphone access without keeping a stream or starting dictation. */
export class BrowserMicrophonePermission {
  state: MicrophonePermission;
  error: string | null = null;
  private generation = 0;

  constructor(private readonly onChange: () => void) {
    this.state = typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function"
      ? "needed" : "unsupported";
  }

  check(): void {
    if (this.state === "unsupported" || this.state === "requesting") return;
    const generation = ++this.generation;
    void navigator.permissions?.query({ name: "microphone" as PermissionName }).then(permission => {
      if (generation !== this.generation) return;
      this.state = permission.state === "granted" ? "granted" : "needed";
      if (this.state === "granted") this.error = null;
      this.onChange();
    }, () => {
      // Some headset browsers support capture without exposing the permission query.
    });
  }

  request(): void {
    if (this.state !== "needed") return;
    const generation = ++this.generation;
    this.state = "requesting";
    this.error = null;
    this.onChange();
    // Call inside the user's input event, before any permission or XR await.
    void this.openMicrophone(generation);
  }

  private async openMicrophone(generation: number): Promise<void> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      for (const track of stream.getTracks()) track.stop();
    } catch (error) {
      if (generation !== this.generation) return;
      this.state = "needed";
      this.error = microphoneAccessError(error);
      this.onChange();
      return;
    }
    if (generation !== this.generation) return;
    this.state = "granted";
    this.onChange();
  }
}
