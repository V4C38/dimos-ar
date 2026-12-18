import type { ReplyAudioCancel } from "./protocol";
import type { BindableWebSocketTransport, ClientClock } from "../ClientContracts";
import type { NavigationMapSnapshot } from "../ClientContracts";
import { validateManipulationModel } from "../manipulation/ManipulationValidation";

export const BULK_RECORD_BYTES = 16384;
export const BULK_UPLOAD_BYTES = 4194304;
export const BULK_ASSET_BYTES = 16777216;
export const BULK_CACHE_BYTES = 67108864;
export const BULK_ASSET_WAIT_S = 120;
export const BULK_FRAME_BUDGET_S = 0.002;
export const BULK_UPLOAD_BUFFER_BYTES = 262144;
export const BULK_UPLOAD_CHUNKS_PER_TICK = 16;
const BULK_UPLOAD_ACK_WINDOW = 4 * (BULK_RECORD_BYTES - 12);
const VOICE_BUFFER_RESERVE = 4 * BULK_RECORD_BYTES;
const BINARY_MAGIC = 0x32425241;
const MAX_REPLY_PCM_BYTES = 24_000 * 2 * 15;
const MAX_REPLY_REQUEST_ID = 2 ** 31;
type RecordObject = Record<string, unknown>;
export interface BulkRef { epoch: string; id: string; revision: string | number; }
type Kind = "model" | "trajectory" | "route";
type Entry = { kind: Kind; parts: number; next: number; bytes: number; metadata: RecordObject; first: unknown[]; second: unknown[];
  lastTime: number;
  started: number; updated: number; value?: RecordObject };
type Wanted = { ref: BulkRef; kind: Kind; started: number; retryAt: number; attempts: number };
export type BulkUploadResult = { id: number; kind?: "localization"; status: "accepted" | "cancelled" | "rejected"; code?: string };
const validatedAssets = new WeakSet<object>();
const validatedArrays = new WeakMap<object, { names?: readonly string[]; lastTime: number }>();
export function isValidatedBulkAsset(value: object): boolean { return validatedAssets.has(value); }
export function validatedBulkArray(value: object) { return validatedArrays.get(value); }
function object(value: unknown): RecordObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected bulk object");
  return value as RecordObject;
}
export function utf8Bytes(text: string): number {
  let size = 0;
  for (let i = 0; i < text.length; i++) { const n = text.charCodeAt(i); size += n < 128 ? 1 : n < 2048 ? 2 : n >= 0xd800 && n <= 0xdbff && i + 1 < text.length ? (++i, 4) : 3; }
  return size;
}
function reference(value: unknown): BulkRef {
  const raw = object(value);
  if (typeof raw.epoch !== "string" || raw.epoch.length > 128 || typeof raw.id !== "string" || raw.id.length > 256 ||
      !(typeof raw.revision === "string" && raw.revision.length <= 256 || Number.isSafeInteger(raw.revision) && Number(raw.revision) >= 0)) throw new Error("Invalid bulk reference");
  return raw as unknown as BulkRef;
}
function key(ref: BulkRef): string { return JSON.stringify([ref.epoch, ref.id, ref.revision]); }
function finite(value: unknown): number { if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Invalid bulk number"); return value; }
function name(value: unknown): string { if (typeof value !== "string" || !value.length || value.length > 256) throw new Error("Invalid bulk name"); return value; }
function vector(value: unknown, count: number): number[] { if (!Array.isArray(value) || value.length !== count) throw new Error("Invalid bulk vector"); value.forEach(finite); return value; }

function freeze(value: unknown): void { if (value && typeof value === "object" && !Object.isFrozen(value)) { for (const item of Object.values(value)) freeze(item); Object.freeze(value); } }
function metadata(entry: Entry): void {
  const raw = entry.metadata;
  if (entry.kind === "trajectory") {
    name(raw.plan_id); finite(raw.duration);
    if (!Array.isArray(raw.joint_names) || !raw.joint_names.length || raw.joint_names.length > 256 || new Set(raw.joint_names).size !== raw.joint_names.length || Number(raw.duration) < 0) throw new Error("Invalid bulk trajectory metadata");
    raw.joint_names.forEach(name);
  } else if (entry.kind === "route") { name(raw.shared_frame_id); finite(raw.ts); if (raw.pose !== undefined && raw.pose !== null) vector(raw.pose, 4); }
  freeze(raw);
}
function item(entry: Entry, value: unknown): void {
  if (entry.kind === "route") vector(value, 4);
  else if (entry.kind === "trajectory") {
    const raw = object(value), time = finite(raw.time);
    if (time < 0 || time < entry.lastTime || time > Number(entry.metadata.duration)) throw new Error("Invalid bulk trajectory time");
    vector(raw.positions, (entry.metadata.joint_names as unknown[]).length); entry.lastTime = time;
    if (entry.first.length >= 8192) throw new Error("Bulk trajectory point budget exceeded");
  }

  freeze(value);
}

/** Bounded incremental records; large assets never pass through a second JSON stringify/parse. */
export class BulkTransfer {
  private epoch = "";
  private sharedFrame = "";
  private frameRevision: number | undefined;
  private ready = false;
  private port: BindableWebSocketTransport | null = null;
  private records: (string | Uint8Array)[] = [];
  private queueBytes = 0;
  private entries = new Map<string, Entry>();
  private wanted = new Map<string, Wanted>();
  private unavailable = new Map<string, string>();
  private ignored = new Set<string>();
  private pins = new Map<string, string>();
  private cacheBytes = 0;
  private uploadSerial = 0;
  private upload: { id: number; kind: "localization"; data: Uint8Array; offset: number; started: number; admitted: boolean; acknowledged: number; ackChunks: boolean } | null = null;
  private lastUploadResult: BulkUploadResult | null = null;
  private voiceId = 0;
  private pendingSpeechStart: string | null = null;
  private voice: { id: number; until: number; resolve: (data: Float32Array) => void; reject: () => void } | null = null;
  private download: { voiceId?: number; id: number; bytes: Uint8Array; offset: number; started: number; shared_frame_id: string; sourceGeneration?: number; map?: NavigationMapHeader } | null = null;
  private mapGrid: { key: string; cells: NavigationMapSnapshot["cells"] } | null = null;
  private deadline = 0;
  private generation = 0;
  private lastProgressAt = 0;
  private lastError: string | null = null;
  private counters = { failures: 0, acknowledgedUploadBytes: 0, maxUnacknowledgedUploadBytes: 0, receivedBytes: 0, sentBytes: 0, records: 0, maxQueueBytes: 0, maxCacheBytes: 0, maxWorkMs: 0, dropped: 0, misses: 0 };
  constructor(private readonly clock: ClientClock, private readonly changed: () => void, private readonly lidar: (bytes: Uint8Array, sourceGeneration?: number) => void,
    private readonly failed: (reason: string) => void,
    private readonly navigationMap?: (snapshot: NavigationMapSnapshot) => void,
    private readonly wantsNavigationMap?: (header: NavigationMapHeader) => boolean,
    private readonly invalidNavigationMap?: (error: unknown) => void) {}
  connect(openPort: () => BindableWebSocketTransport, hello: { client_id: string; bulk_token: string; bulk_epoch: string; shared_frame_id: string }): void {
    if (this.epoch !== hello.bulk_epoch) this.reset();
    else if (this.port) this.retireSocket();
    this.epoch = hello.bulk_epoch;
    this.sharedFrame = hello.shared_frame_id;
    this.deadline = this.clock.now() + 5;
    const generation = this.generation;
    try {
      const port = this.port = openPort();
      port.bind({
        onTransportOpen: () => {
          if (generation === this.generation) this.send({
            type: "bulk_hello_request", protocol_version: 2, client_id: hello.client_id, token: hello.bulk_token,
          });
        },
        onTransportClose: () => { if (generation === this.generation) this.fail("Bulk connection closed"); },
        onTransportText: text => { if (generation === this.generation) this.enqueue(text); },
        onTransportBinary: data => {
          if (generation !== this.generation) return;
          if (data.byteLength > BULK_RECORD_BYTES || this.records.length >= 256 || this.queueBytes + data.byteLength > BULK_UPLOAD_BYTES) {
            this.fail("Bulk receive budget exceeded"); return;
          }
          this.records.push(data); this.queueBytes += data.byteLength;
          this.counters.receivedBytes += data.byteLength;
          this.counters.maxQueueBytes = Math.max(this.counters.maxQueueBytes, this.queueBytes);
        },
      });
      port.connect();
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
    }
  }
  private retireSocket(): void {
    const port = this.port;
    this.generation++;
    this.port = null;
    this.ready = false;
    this.pendingSpeechStart = null;
    this.rejectReplyAudio();
    if (this.upload) {
      const { id, kind } = this.upload;
      this.lastUploadResult = { id, kind, status: "rejected", code: "bulk_disconnected" };
    }
    this.upload = this.download = null;
    this.records = []; this.queueBytes = 0;
    this.mapGrid = null;
    for (const [id, entry] of this.entries) if (!entry.value) this.removeEntry(id);
    for (const wanted of this.wanted.values()) {
      wanted.retryAt = this.clock.now();
      wanted.attempts = 0;
    }
    try { port?.close(); } catch { /* The socket is already retired locally. */ }
  }
  reset(): void {
    this.retireSocket();
    this.epoch = "";
    this.entries.clear(); this.wanted.clear(); this.unavailable.clear(); this.ignored.clear(); this.pins.clear(); this.cacheBytes = 0;
    this.frameRevision = undefined;
    this.lastUploadResult = null; this.lastProgressAt = 0;
  }
  setFrameRevision(revision: number): void {
    if (revision === this.frameRevision) return;
    this.frameRevision = revision;
    if (this.download && !this.download.map && !this.download.voiceId) this.download = null;
  }

  setSharedFrame(sharedFrame: string): void {
    if (sharedFrame === this.sharedFrame) return;
    this.sharedFrame = sharedFrame;
    this.cancelUpload("localization");
    if (!this.download?.map && !this.download?.voiceId) this.download = null;
    for (const [id, entry] of this.entries) if (entry.kind === "route") {
      this.removeEntry(id); this.ignore(id);
    }
    for (const [id, wanted] of this.wanted) if (wanted.kind === "route") this.wanted.delete(id);
  }
  diagnostics() { return { ...this.counters, queuedBytes: this.queueBytes, cacheBytes: this.cacheBytes, assets: this.entries.size,
    pendingAssets: this.wanted.size, unavailableAssets: this.unavailable.size, lastProgressAt: this.lastProgressAt, lastError: this.lastError, ready: this.ready }; }
  get uploading(): boolean { return this.upload !== null; }
  uploadDeadline(): number | null { return this.upload ? this.upload.started + 30 : null; }
  uploadResult(): BulkUploadResult | null { return this.lastUploadResult; }
  uploadLocalization(data: Uint8Array, captureId: string): void {
    if (!this.port || !this.ready) throw new Error("Bulk channel is not ready");
    if (typeof captureId !== "string" || !captureId.trim() || captureId.length > 128) throw new Error("Localization capture generation is required");
    if (data.byteLength < 6 || data.byteLength > BULK_UPLOAD_BYTES || this.upload) throw new Error("Localization bulk upload unavailable");
    this.uploadSerial = (this.uploadSerial + 1) >>> 0;
    this.lastUploadResult = null;
    const ackChunks = this.bufferedBytes() === undefined;
    this.upload = { id: this.uploadSerial, kind: "localization", data, offset: 0, started: this.clock.now(),
      admitted: false, acknowledged: 0, ackChunks };
    this.send({ type: "bulk_upload_begin", kind: "localization", upload_id: this.upload.id,
      total_bytes: data.byteLength, capture_id: captureId, ...(ackChunks ? { ack_chunks: true } : {}) });
  }
  speech(type: "speech_start" | "speech_commit" | "speech_cancel", request_id: string): void {
    if (!this.ready) {
      // The control hello can enable Agent before the paired audio socket opens.
      // StreamingRecognition retains the first frames until the provider is ready.
      if (type === "speech_start" && this.port) { this.pendingSpeechStart = request_id; return; }
      if (type === "speech_cancel") {
        if (this.pendingSpeechStart === request_id) this.pendingSpeechStart = null;
        return;
      }
      throw new Error("Audio connection unavailable");
    }
    this.send({ type, request_id });
  }

  microphone(samples: Float32Array): void {
    if (!this.ready || !this.port) throw new Error("Audio connection unavailable");
    const limit = (BULK_RECORD_BYTES - 4) / 2;
    for (let offset = 0; offset < samples.length; offset += limit) {
      const length = Math.min(limit, samples.length - offset);
      if ((this.bufferedBytes() ?? 0) + 4 + length * 2 > BULK_UPLOAD_BUFFER_BYTES) {
        throw new Error("Audio connection congested");
      }
      const packet = new Uint8Array(4 + length * 2);
      packet.set([65, 82, 86, 49]); // ARV1
      const view = new DataView(packet.buffer);
      for (let i = 0; i < length; i++) {
        view.setInt16(4 + i * 2, Math.max(-32768, Math.min(32767, Math.round(samples[offset + i] * 32768))), true);
      }
      try { this.port.sendBinary(packet); }
      catch (error) {
        this.fail(error instanceof Error ? error.message : String(error));
        return;
      }
      this.counters.sentBytes += packet.length;
    }
  }

  cancelUpload(kind?: "localization"): void {
    const upload = this.upload;
    if (!upload || kind !== undefined && upload.kind !== kind) return;
    this.upload = null;
    this.lastUploadResult = { id: upload.id, kind: upload.kind, status: "cancelled" };
    this.send({ type: "bulk_upload_cancel", upload_id: upload.id });
    this.changed();
  }
  replyAudio(text: string): Promise<Float32Array> {
    return new Promise((resolve, reject) => {
      const unavailable = () => reject(new Error("Spoken reply unavailable"));
      if (!this.ready || typeof text !== "string" || !text.trim() ||
          text.length > 480 || Array.from(text).length > 240) { unavailable(); return; }
      this.rejectReplyAudio();
      this.voiceId = this.voiceId % MAX_REPLY_REQUEST_ID + 1;
      this.voice = { id: this.voiceId, until: this.clock.now() + 20, resolve, reject: unavailable };
      this.send({ type: "agent_audio_request", request_id: this.voice.id, text });
    });
  }

  cancelReplyAudio(): void {
    const id = this.voice?.id;
    this.rejectReplyAudio();
    if (this.ready && id !== undefined) {
      this.send({ type: "agent_audio_cancel", request_id: id } satisfies ReplyAudioCancel);
    }
  }

  private rejectReplyAudio(): void {
    const voice = this.voice;
    this.voice = null;
    if (this.download?.voiceId !== undefined) this.download = null;
    voice?.reject();
  }

  private bufferedBytes(): number | undefined {
    const bytes = this.port?.bufferedAmount?.();
    return bytes !== undefined && Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined;
  }

  tick(dictating = false): void {
    const start = this.clock.now();
    if (this.voice && start >= this.voice.until) this.cancelReplyAudio();
    if (this.port && !this.ready && start >= this.deadline) { this.fail("Bulk handshake timed out"); return; }
    if (this.upload && start - this.upload.started > 30) {
      const { id, kind } = this.upload;
      this.upload = null;
      this.lastUploadResult = { id, kind, status: "rejected", code: "upload_timeout" };
      this.send({ type: "bulk_upload_cancel", upload_id: id }); this.changed();
    }
    if (this.download && start - this.download.started > 5) {
      if (this.download.voiceId !== undefined) this.cancelReplyAudio();
      else { this.fail("Bulk transfer timed out"); return; }
    }
    // Fresh camera pixels have an image-age deadline; optional asset parsing follows.
    const chunkLimit = dictating ? 1 : BULK_UPLOAD_CHUNKS_PER_TICK;
    const bufferLimit = BULK_UPLOAD_BUFFER_BYTES - VOICE_BUFFER_RESERVE;
    for (let sent = 0; sent < chunkLimit && this.clock.now() - start < BULK_FRAME_BUDGET_S; sent++) {
      const upload = this.upload;
      if (!this.ready || !upload?.admitted || upload.offset === upload.data.length) break;
      const count = Math.min(BULK_RECORD_BYTES - 12, upload.data.length - upload.offset);
      if (upload.ackChunks) {
        const window = dictating ? BULK_RECORD_BYTES - 12 : BULK_UPLOAD_ACK_WINDOW;
        if (upload.offset - upload.acknowledged + count > window) break;
      } else {
        const buffered = this.bufferedBytes();
        if (buffered === undefined) { this.fail("Bulk send buffer unavailable"); return; }
        if (buffered + count + 12 > bufferLimit) break;
      }
      const packet = new Uint8Array(count + 12), header = new DataView(packet.buffer);
      header.setUint32(0, BINARY_MAGIC, true); header.setUint32(4, upload.id, true); header.setUint32(8, upload.offset, true);
      packet.set(upload.data.subarray(upload.offset, upload.offset + count), 12);
      upload.offset += count;
      if (upload.ackChunks) this.counters.maxUnacknowledgedUploadBytes = Math.max(
        this.counters.maxUnacknowledgedUploadBytes, upload.offset - upload.acknowledged);
      try { this.port!.sendBinary(packet); }
      catch (error) { this.fail(error instanceof Error ? error.message : String(error)); return; }
      this.counters.sentBytes += packet.byteLength;
    }
    // The count cap also bounds work under deterministic clocks and coarse native timers.
    let processed = 0;
    while (this.records.length && processed++ < 4 && this.clock.now() - start < BULK_FRAME_BUDGET_S) {
      const item = this.records.shift()!; this.queueBytes -= typeof item === "string" ? utf8Bytes(item) : item.byteLength;
      try {
        if (typeof item === "string") this.receive(object(JSON.parse(item)), utf8Bytes(item));
        else this.binary(item);
      } catch (error) { this.fail(error instanceof Error ? error.message : String(error)); return; }
    }
    this.counters.maxWorkMs = Math.max(this.counters.maxWorkMs, (this.clock.now() - start) * 1000);
  }
  hydrate(input: RecordObject): { value: RecordObject; pending: boolean; deadline: number | null; unavailable: boolean; pendingActiveRoute: boolean } {
    let pendingActiveRoute = false;
    let pending = false, unavailable = false, deadline: number | null = null;
    const visit = (value: RecordObject): RecordObject => {
      const result = { ...value };
      for (const [field, kind] of [["model", "model"], ["plan", "trajectory"], ["route", "route"]] as const) {
        const raw = result[`${field}_ref`]; if (raw === undefined) continue;
        const ref = reference(raw); if (ref.epoch !== this.epoch) throw new Error("Bulk reference epoch mismatch");
        const id = key(ref);
        this.pins.set(field, id);
        const asset = this.entries.get(id);
        if (!asset?.value) {
          this.request(ref, kind);
          if (this.unavailable.has(id)) unavailable = true;
          else {
            pending = true;
            if (kind === "route") pendingActiveRoute = true;
            deadline = Math.max(deadline ?? 0, (this.wanted.get(id)?.started ?? asset?.started ?? this.clock.now()) + BULK_ASSET_WAIT_S);
          }
          continue;
        }
        this.entries.delete(id); this.entries.set(id, asset);
        if (asset.kind !== kind) throw new Error("Bulk reference kind mismatch");
        if (kind === "model") result.model = asset.value;
        else if (kind === "trajectory") {
          if (result.type === "manipulation_result") Object.assign(result, asset.value, value);
          else result.plan = asset.value;
        } else Object.assign(result, asset.value, value, { path_poses: asset.value.path_poses });
      }
      if (result.active_goal && typeof result.active_goal === "object") {
        const goal = visit(object(result.active_goal)); result.active_goal = { ...goal, path_poses: goal.path_poses ?? [] };
      }
      if (result.type === "nav_goal" && result.route_ref && result.path_poses === undefined) result.path_poses = [];
      if (result.type === "manipulation_state") {
        if (result.model_ref && !result.model) { result.available = false; result.message = unavailable ? "Robot model is unavailable" : "Loading robot model"; }
        if (result.plan_ref && !result.plan) result.plan = null;
      }
      return result;
    };
    const value = visit(input);
    return { value, pending, deadline, unavailable, pendingActiveRoute };
  }
  private enqueue(text: string): void {
    for (const line of text.split("\n").filter(line => line.trim())) {
      const bytes = utf8Bytes(line); this.counters.receivedBytes += bytes;
      if (bytes > BULK_RECORD_BYTES || this.records.length >= 256 || this.queueBytes + bytes > BULK_UPLOAD_BYTES) { this.fail("Bulk receive budget exceeded"); return; }
      if (bytes < 1024) {
        try {
          const control = object(JSON.parse(line));
          if (["bulk_hello", "bulk_upload_ready", "bulk_upload_ack", "bulk_upload_result", "bulk_error"].includes(String(control.type))) { this.receive(control, bytes); continue; }
        } catch (error) { this.fail(error instanceof Error ? error.message : String(error)); return; }
      }
      this.records.push(line); this.queueBytes += bytes; this.counters.maxQueueBytes = Math.max(this.counters.maxQueueBytes, this.queueBytes);
    }
  }
  private receive(raw: RecordObject, bytes: number): void {
    if (raw.type === "bulk_hello") {
      if (this.ready || raw.protocol_version !== 2 || raw.epoch !== this.epoch) throw new Error("Incompatible bulk handshake");
      this.ready = true;
      this.lastError = null;
      const request = this.pendingSpeechStart;
      this.pendingSpeechStart = null;
      if (request) this.speech("speech_start", request);
      this.changed(); return;
    }
    if (!this.ready) throw new Error("Bulk payload before handshake");
    if (raw.type === "bulk_error") {
      if (raw.code !== "asset_unavailable") throw new Error("Unknown bulk error");
      const ref = reference(raw), id = key(ref), wanted = this.wanted.get(id), entry = this.entries.get(id);
      if (ref.epoch !== this.epoch || !wanted || wanted.kind !== raw.kind) return;
      // A delayed cache-miss reply cannot erase a transfer already making progress.
      if (entry && (entry.value || this.clock.now() - entry.updated < 5)) return;
      this.removeEntry(id);
      this.counters.misses++;
      if (wanted.attempts >= 3) this.markUnavailable(id, "asset_unavailable");
      else wanted.retryAt = this.clock.now() + Math.min(8, 2 ** Math.max(0, wanted.attempts - 1));
      this.changed(); return;
    }
    if (raw.type === "bulk_upload_ready") { if (this.upload && this.upload.id === raw.upload_id) this.upload.admitted = true; return; }
    if (raw.type === "bulk_upload_ack") {
      const upload = this.upload;
      if (!upload?.ackChunks || upload.id !== raw.upload_id) return;
      const offset = raw.received_bytes;
      if (!upload.admitted || typeof offset !== "number" || !Number.isSafeInteger(offset) ||
          offset <= 0 || offset > upload.offset) throw new Error("Invalid bulk upload acknowledgement");
      if (offset > upload.acknowledged) {
        this.counters.acknowledgedUploadBytes += offset - upload.acknowledged;
        upload.acknowledged = offset;
      }
      return;
    }
    if (raw.type === "bulk_upload_result") {
      const upload = this.upload;
      if (!upload || upload.id !== raw.upload_id) return;
      if (!["accepted", "cancelled", "rejected"].includes(String(raw.status))) throw new Error("Invalid upload result");
      this.lastUploadResult = { id: upload.id, kind: upload.kind, status: raw.status as BulkUploadResult["status"],
        ...(typeof raw.code === "string" ? { code: raw.code.slice(0, 128) } : {}) };
      this.upload = null; this.changed(); return;
    }
    if (raw.type === "bulk_binary_begin") {
      if (raw.epoch !== this.epoch || !Number.isSafeInteger(raw.id) || Number(raw.id) < 0 ||
          Number(raw.id) > 0xffffffff || !Number.isSafeInteger(raw.total_bytes) || Number(raw.total_bytes) < 0 || Number(raw.total_bytes) > (raw.kind === "agent_audio" ? MAX_REPLY_PCM_BYTES : 65536)) {
        throw new Error("Invalid bulk binary header");
      }
      let map: NavigationMapHeader | undefined;
      if (raw.kind === "agent_audio") {
        if (!Number.isSafeInteger(raw.request_id) || Number(raw.request_id) < 1 ||
          Number(raw.request_id) > MAX_REPLY_REQUEST_ID || Number(raw.total_bytes) % 2) {
          throw new Error("Invalid audio header");
        }
        if (!this.voice || this.voice.id !== raw.request_id) return;
        if (!raw.total_bytes) { this.rejectReplyAudio(); return; }
      } else if (raw.kind === "navigation_map") {
        try { map = decodeNavigationMapHeader(raw); }
        catch (error) { this.download = null; this.dropNavigationMap(error); return; }
        if (!this.wantsNavigationMap?.(map)) { this.download = null; return; }
      } else {
        if (raw.kind !== "lidar" || Number(raw.total_bytes) < 16) throw new Error("Invalid LiDAR bulk header");
        if (raw.shared_frame_id !== this.sharedFrame ||
          raw.frame_revision !== undefined && raw.frame_revision !== this.frameRevision) {
          this.download = null; return;
        }
        if (raw.source_generation !== undefined && (!Number.isSafeInteger(raw.source_generation) || Number(raw.source_generation) < 0)) {
          throw new Error("Invalid LiDAR source generation");
        }
      }
      this.download = { id: Number(raw.id), bytes: new Uint8Array(Number(raw.total_bytes)), offset: 0,
        voiceId: raw.kind === "agent_audio" ? Number(raw.request_id) : undefined,
        started: this.clock.now(), shared_frame_id: String(raw.shared_frame_id),
        sourceGeneration: raw.source_generation as number | undefined, map };
      if (map && Number(raw.total_bytes) === 0) {
        this.download = null;
        this.finishNavigationMap(map, new Uint8Array(0));
      }
      return;
    }
    if (raw.type !== "bulk_record") throw new Error("Unknown bulk frame");
    const ref = reference(raw); if (ref.epoch !== this.epoch) throw new Error("Bulk record epoch mismatch");
    if (!["model", "trajectory", "route"].includes(String(raw.kind)) || !Number.isSafeInteger(raw.part) || !Number.isSafeInteger(raw.parts) || Number(raw.parts) < 1 || Number(raw.parts) > 2048 || Number(raw.part) < 0 || Number(raw.part) >= Number(raw.parts)) throw new Error("Invalid bulk record ordering");
    const id = key(ref); let entry = this.entries.get(id);
    if (this.unavailable.has(id) || this.ignored.has(id) && Number(raw.part) !== 0) return;
    if (!entry) {
      if (Number(raw.part) !== 0) throw new Error("Missing first bulk record");
      if (!this.reserve(bytes, id, true)) { this.markUnavailable(id, "cache_capacity"); return; }
      entry = { kind: raw.kind as Kind, parts: Number(raw.parts), next: 0, bytes: 0, metadata: {}, first: [], second: [],
        lastTime: -1,
        started: this.clock.now(), updated: this.clock.now() }; this.entries.set(id, entry);
      this.ignored.delete(id);
    }
    if (entry.value || Number(raw.part) < entry.next) return;
    if (entry.kind !== raw.kind || entry.parts !== raw.parts || Number(raw.part) !== entry.next) throw new Error("Out of order bulk record");
    if (entry.bytes + bytes > BULK_ASSET_BYTES) throw new Error("Bulk asset exceeds budget");
    if (!this.reserve(bytes, id, false)) { this.markUnavailable(id, "cache_capacity"); return; }
    const data = object(raw.data);
    if (data.metadata !== undefined) {
      if (entry.next !== 0) throw new Error("Late bulk metadata");
      entry.metadata = object(data.metadata);
      if (entry.kind === "route" && entry.metadata.shared_frame_id !== this.sharedFrame) { this.removeEntry(id); this.ignore(id); return; }
      metadata(entry);
    }
    const first = entry.kind === "model" ? data.links : data.points;
    const second = entry.kind === "model" ? data.joints : undefined;
    for (const [items, destination] of [[first, entry.first], [second, entry.second]] as const) {
      if (items === undefined) continue;
      if (!Array.isArray(items) || items.length > 2048 || destination.length + items.length > (entry.kind === "model" ? 256 : 16384)) throw new Error("Bulk item budget exceeded");
      for (const value of items) { item(entry, value); destination.push(value); }
    }
    entry.next++; entry.bytes += bytes; this.cacheBytes += bytes; this.counters.records++;
    entry.updated = this.lastProgressAt = this.clock.now();
    const wanted = this.wanted.get(id);
    if (wanted) wanted.retryAt = this.clock.now() + 5;
    this.counters.maxCacheBytes = Math.max(this.counters.maxCacheBytes, this.cacheBytes);
    if (entry.next === entry.parts) {
      if (entry.kind === "trajectory" && !entry.first.length) throw new Error("Incomplete bulk asset");
      Object.freeze(entry.first); Object.freeze(entry.second);
      const value = entry.kind === "model" ? { ...entry.metadata, links: entry.first, joints: entry.second }
        : { ...entry.metadata, [entry.kind === "trajectory" ? "trajectory" : "path_poses"]: entry.first };
      if (entry.kind === "model") validateManipulationModel(value);
      entry.value = Object.freeze(value);
      validatedAssets.add(value);
      validatedArrays.set(entry.first, { names: entry.kind === "trajectory" ? entry.metadata.joint_names as string[] : undefined, lastTime: entry.lastTime });
      this.wanted.delete(id); this.changed();
    }
  }
  private binary(data: Uint8Array): void {
    try {
      if (!this.ready || data.byteLength <= 12 || data.byteLength > BULK_RECORD_BYTES) throw new Error("Invalid bulk binary frame");
      const header = new DataView(data.buffer, data.byteOffset, data.byteLength), download = this.download;
      if (header.getUint32(0, true) !== BINARY_MAGIC) throw new Error("Invalid bulk binary magic");
      if (!download || header.getUint32(4, true) !== download.id || !download.map && !download.voiceId && download.shared_frame_id !== this.sharedFrame) return;
      if (header.getUint32(8, true) !== download.offset || download.offset + data.byteLength - 12 > download.bytes.length) throw new Error("Invalid bulk binary ordering");
      download.bytes.set(data.subarray(12), download.offset); download.offset += data.byteLength - 12;
      if (download.offset === download.bytes.length) {
        this.download = null;
        if (download.voiceId) {
          if (this.voice?.id !== download.voiceId) return;
          const pcm = new DataView(download.bytes.buffer);
          const samples = new Float32Array(pcm.byteLength / 2);
          for (let i = 0; i < samples.length; i++) samples[i] = pcm.getInt16(i * 2, true) / 32768;
          this.voice.resolve(samples);
          this.voice = null;
        } else if (download.map) {
          this.finishNavigationMap(download.map, download.bytes);
        } else this.lidar(download.bytes, download.sourceGeneration);
      }
    } catch (error) { this.fail(error instanceof Error ? error.message : String(error)); }
  }
  private request(ref: BulkRef, kind: Kind): void {
    const id = key(ref), now = this.clock.now();
    if (!this.ready || this.unavailable.has(id)) return;
    const entry = this.entries.get(id);
    let wanted = this.wanted.get(id);
    if (!wanted) {
      if (this.wanted.size >= 64) { this.markUnavailable(id, "request_capacity"); return; }
      wanted = { ref, kind, started: entry?.started ?? now, retryAt: now, attempts: 0 };
      this.wanted.set(id, wanted);
    }
    if (now - wanted.started >= BULK_ASSET_WAIT_S) { this.markUnavailable(id, "asset_timeout"); return; }
    if (entry && now - entry.updated < 5 || now < wanted.retryAt) return;
    if (wanted.attempts >= 3) { this.markUnavailable(id, "asset_unavailable"); return; }
    wanted.attempts++; wanted.retryAt = now + 5;
    this.send({ type: "bulk_get", kind, ...ref });
  }
  private removeEntry(id: string): void {
    const entry = this.entries.get(id);
    if (entry) { this.cacheBytes -= entry.bytes; this.entries.delete(id); }
  }
  private ignore(id: string): void {
    this.ignored.add(id);
    while (this.ignored.size > 64) this.ignored.delete(this.ignored.values().next().value!);
  }
  private markUnavailable(id: string, reason: string): void {
    this.removeEntry(id); this.wanted.delete(id); this.unavailable.set(id, reason);
    while (this.unavailable.size > 64) this.unavailable.delete(this.unavailable.keys().next().value!);
    this.counters.dropped++; this.changed();
  }
  private reserve(bytes: number, id: string, newEntry: boolean): boolean {
    while (this.cacheBytes + bytes > BULK_CACHE_BYTES || this.entries.size + Number(newEntry) > 32) {
      const victim = [...this.entries.keys()].find(candidate => candidate !== id && ![...this.pins.values()].includes(candidate));
      if (victim === undefined) return false;
      this.removeEntry(victim); this.ignore(victim); this.counters.dropped++;
    }
    return true;
  }
  private send(value: RecordObject): void {
    const text = JSON.stringify(value) + "\n";
    try { this.port?.sendText(text); this.counters.sentBytes += utf8Bytes(text); }
    catch (error) { this.fail(error instanceof Error ? error.message : String(error)); }
  }
  private dropNavigationMap(error: unknown): void {
    this.counters.dropped++;
    this.invalidNavigationMap?.(error);
  }
  private finishNavigationMap(header: NavigationMapHeader, bytes: Uint8Array): void {
    if (!this.wantsNavigationMap?.(header)) return;
    const previous = this.mapGrid;
    const key = JSON.stringify([header.subscription_id, header.grid_id, header.odom_reference_id,
      header.source_generation, header.width, header.height, header.resolution, header.origin]);
    try {
      const cells = previous?.key === key ? previous.cells : undefined;
      const snapshot = decodeNavigationMap(header, bytes, cells);
      if (header.grid_included) {
        this.mapGrid = { key, cells: snapshot.cells };
        this.send({ type: "navigation_map_grid_ack", subscription_id: header.subscription_id, grid_id: header.grid_id });
      }
      this.navigationMap?.(snapshot);
    } catch (error) { this.dropNavigationMap(error); }
  }
  private fail(reason: string): void {
    this.counters.failures++;
    this.lastError = reason;
    this.retireSocket();
    this.changed();
    this.failed(reason);
  }
}

export type NavigationMapHeader = Omit<NavigationMapSnapshot, "cells" | "heights" | "route"> & {
  height_count: number;
  route_count: number;
  grid_id: string;
  grid_included: boolean;
};

export function decodeNavigationMapHeader(data: Record<string, unknown>): NavigationMapHeader {
  const bounded = (key: string, min: number, max: number): number => {
    const value = data[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid navigation map ${key}`);
    return value;
  };
  const vector = <T extends readonly number[]>(key: string, length: number): T => {
    const value = data[key];
    if (!Array.isArray(value) || value.length !== length || !value.every(Number.isFinite)) {
      throw new Error(`Invalid navigation map ${key}`);
    }
    return Object.freeze([...value]) as unknown as T;
  };
  const stringField = (key: string): string => {
    const value = data[key];
    if (typeof value !== "string" || !value || value.length > 128) throw new Error(`Invalid navigation map ${key}`);
    return value;
  };
  const resolution = data.resolution;
  const map_odom_rotation = vector<readonly [number, number, number, number]>("map_odom_rotation", 4);
  if (Math.abs(Math.hypot(...map_odom_rotation) - 1) > 0.001) throw new Error("Invalid navigation map rotation");
  if (typeof resolution !== "number" || !Number.isFinite(resolution) || resolution <= 0) throw new Error("Invalid navigation map resolution");
  const width = bounded("width", 1, 240), height = bounded("height", 1, 240);
  const height_count = bounded("height_count", 0, 128), route_count = bounded("route_count", 0, 256);
  if (typeof data.grid_included !== "boolean" || typeof data.grid_id !== "string" || !/^[0-9a-f]{64}$/.test(data.grid_id)) throw new Error("Invalid navigation map grid identity");
  if (data.total_bytes !== (data.grid_included ? width * height : 0) + height_count * 12 + route_count * 16) {
    throw new Error("Invalid navigation map payload length");
  }
  return {
    subscription_id: stringField("subscription_id"),
    sequence: bounded("sequence", 0, Number.MAX_SAFE_INTEGER),
    snapshot_sequence: bounded("snapshot_sequence", 0, Number.MAX_SAFE_INTEGER),
    odom_reference_id: stringField("odom_reference_id"),
    shared_frame_id: stringField("shared_frame_id"),
    map_odom_rotation,
    source_generation: bounded("source_generation", 0, Number.MAX_SAFE_INTEGER),
    width, height, resolution, height_count, route_count, grid_id: data.grid_id, grid_included: data.grid_included,
    origin: vector("origin", 2),
    robot: vector("robot", 3),
    target: data.target === null ? null : vector<readonly [number, number, number]>("target", 3),
  };
}

export function decodeNavigationMap(header: NavigationMapHeader, bytes: Uint8Array, previousCells?: NavigationMapSnapshot["cells"]): NavigationMapSnapshot {
  const { height_count, route_count, grid_included, grid_id: _gridId, ...metadata } = header;
  const cellCount = metadata.width * metadata.height;
  const gridBytes = grid_included ? cellCount : 0;
  if (bytes.byteLength !== gridBytes + 12 * height_count + 16 * route_count) {
    throw new Error("Invalid navigation map payload length");
  }
  let cells = previousCells;
  if (grid_included) {
    const wireCells = new Int8Array(bytes.buffer, bytes.byteOffset, cellCount);
    const displayCells = new Uint8Array(cellCount);
    for (let i = 0; i < cellCount; i++) {
      const cost = wireCells[i];
      if (cost < -1 || cost > 100) throw new Error("Invalid navigation map cost");
      displayCells[i] = cost + 1;
    }
    cells = Object.freeze({
      length: cellCount,
      costAt: (index: number) => displayCells[index] === undefined ? undefined : displayCells[index] - 1,
      copyDisplayBytes: (destination: Uint8Array) => { destination.set(displayCells); },
    });
  }
  if (!cells || cells.length !== cellCount) throw new Error("Missing acknowledged navigation map grid");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = gridBytes;
  const next = (): number => {
    const value = view.getFloat32(offset, true);
    offset += 4;
    if (!Number.isFinite(value)) throw new Error("Invalid navigation map coordinate");
    return value;
  };
  const heights = Array.from({ length: height_count }, () => Object.freeze([next(), next(), next()] as const));
  const route = Array.from({ length: route_count }, () => Object.freeze([next(), next(), next(), next()] as const));
  return Object.freeze({ ...metadata, cells, heights: Object.freeze(heights), route: Object.freeze(route) });
}
