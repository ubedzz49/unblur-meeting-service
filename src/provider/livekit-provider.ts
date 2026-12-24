import { randomUUID } from "node:crypto";
import {
  AccessToken,
  DirectFileOutput,
  EgressClient,
  RoomServiceClient,
  TrackType,
  WebhookReceiver,
} from "livekit-server-sdk";
import { AttendanceStore } from "../attendance/store.js";
import { logger } from "../logger.js";
import { CreateRoomInput, CreateRoomResult, VideoRoomProvider } from "./daily-provider.js";

// Self-hosted LiveKit (open source, runs as one container, no account or card). The join URL
// handed to the web app is LIVEKIT_PUBLIC_URL plus the room name, and mintJoinToken adds a
// signed per-user token. The web app sees provider=livekit and connects with LiveKit's client.
export interface LiveKitConfig {
  apiKey: string;
  apiSecret: string;
  // where meeting-service reaches the LiveKit server's API, e.g. http://livekit:7880
  serverUrl: string;
  // where browsers reach it: an absolute ws(s):// URL, or a same-origin path like /livekit
  publicUrl: string;
  // record each participant's audio in resolution rooms, through LiveKit's Egress service
  recordAudio: boolean;
}

export function liveKitConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LiveKitConfig {
  const { LIVEKIT_API_KEY, LIVEKIT_API_SECRET, LIVEKIT_URL, LIVEKIT_PUBLIC_URL } = env;
  if (!LIVEKIT_API_KEY || !LIVEKIT_API_SECRET || !LIVEKIT_URL || !LIVEKIT_PUBLIC_URL) {
    throw new Error("LIVEKIT_API_KEY, LIVEKIT_API_SECRET, LIVEKIT_URL and LIVEKIT_PUBLIC_URL must all be set");
  }
  return {
    apiKey: LIVEKIT_API_KEY,
    apiSecret: LIVEKIT_API_SECRET,
    serverUrl: LIVEKIT_URL,
    publicUrl: LIVEKIT_PUBLIC_URL.replace(/\/+$/, ""),
    recordAudio: env.LIVEKIT_RECORD_AUDIO === "true",
  };
}

// how long an empty room lingers before LiveKit closes it, so a dropped participant can rejoin
const EMPTY_ROOM_TIMEOUT_SECONDS = 10 * 60;

export interface RoomService {
  createRoom(options: { name: string; emptyTimeout?: number }): Promise<unknown>;
  deleteRoom(name: string): Promise<void>;
}

// Only paid 1:1 sessions are recorded: they are the ones a poster can complain about, and the
// ones AI notes are made for. Seminar and GD rooms are never recorded.
const RECORDED_ROOM_PREFIX = "resolution-";

// Where a participant's audio file goes in the recordings bucket. recording-service and
// ai-notes-service both parse this layout, so keep the three in step:
//   recordings/<room>/<start ms>-<identity>-<track sid>.ogg
export function recordingPath(room: string, startedAtMs: number, identity: string, trackSid: string): string {
  return `recordings/${room}/${startedAtMs}-${identity}-${trackSid}.ogg`;
}

export interface AudioRecorder {
  // writes one audio track to the bucket set up in the Egress service's own config
  recordTrack(room: string, trackSid: string, filepath: string): Promise<void>;
}

class EgressAudioRecorder implements AudioRecorder {
  private readonly egress: EgressClient;

  constructor(config: LiveKitConfig) {
    this.egress = new EgressClient(config.serverUrl, config.apiKey, config.apiSecret);
  }

  async recordTrack(room: string, trackSid: string, filepath: string): Promise<void> {
    // a track egress copies the Opus audio as it arrives, with no re-encoding, so it is cheap
    // no manifest: the audio file's own name already says whose it is and when it started
    await this.egress.startTrackEgress(room, new DirectFileOutput({ filepath, disableManifest: true }), trackSid);
  }
}

export class LiveKitVideoProvider implements VideoRoomProvider {
  private readonly rooms: RoomService;
  private readonly webhooks: WebhookReceiver;
  private readonly recorder: AudioRecorder;

  constructor(
    private readonly config: LiveKitConfig,
    private readonly attendance: AttendanceStore,
    rooms?: RoomService,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
    recorder?: AudioRecorder,
  ) {
    this.rooms = rooms ?? new RoomServiceClient(config.serverUrl, config.apiKey, config.apiSecret);
    this.webhooks = new WebhookReceiver(config.apiKey, config.apiSecret);
    this.recorder = recorder ?? new EgressAudioRecorder(config);
  }

  async createRoom(input: CreateRoomInput): Promise<CreateRoomResult> {
    await this.rooms.createRoom({ name: input.name, emptyTimeout: EMPTY_ROOM_TIMEOUT_SECONDS });
    const params = new URLSearchParams({ provider: "livekit", room: input.name });
    const baseUrl = `${this.config.publicUrl}?${params.toString()}`;
    // Daily's plain room link lets anyone with it join anonymously; LiveKit needs a token for
    // every participant, so the shared link carries a guest token. mintJoinToken swaps in a
    // per-user one where attendance has to be attributed.
    const joinUrl = await this.mintJoinToken(input.name, baseUrl, `guest-${randomUUID().slice(0, 8)}`, input.expiresAt);
    return { providerRoomId: input.name, joinUrl };
  }

  async endRoom(providerRoomId: string): Promise<void> {
    try {
      await this.rooms.deleteRoom(providerRoomId);
    } catch (err) {
      // LiveKit already closed an empty room on its own timeout, which is the same end state
      if (!/not found/i.test(String((err as Error)?.message))) throw err;
    }
  }

  async mintJoinToken(providerRoomId: string, baseJoinUrl: string, userId: string, expiresAt: Date): Promise<string> {
    const ttlSeconds = Math.max(60, Math.floor(expiresAt.getTime() / 1000) - this.now());
    const token = new AccessToken(this.config.apiKey, this.config.apiSecret, { identity: userId, ttl: ttlSeconds });
    // canUpdateOwnMetadata lets the web app replace the id with the user's display name
    token.addGrant({ roomJoin: true, room: providerRoomId, canPublish: true, canSubscribe: true, canUpdateOwnMetadata: true });
    const url = new URL(baseJoinUrl, "http://placeholder.invalid");
    url.searchParams.set("token", await token.toJwt());
    // keep a relative base relative: only the path and query go back out
    return baseJoinUrl.startsWith("/") ? `${url.pathname}${url.search}` : url.toString();
  }

  async getAttendedSeconds(providerRoomId: string, userId: string): Promise<number> {
    return this.attendance.attendedSeconds(providerRoomId, userId, this.now());
  }

  async startRecording(): Promise<void> {
    // LiveKit records per audio track instead, from the track_published webhook below
  }

  // Verifies a LiveKit webhook (signed with the API secret) and records joins and leaves.
  // Throws when the signature doesn't check out.
  async handleWebhook(rawBody: string, authorization: string | undefined): Promise<void> {
    const event = await this.webhooks.receive(rawBody, authorization);
    const room = event.room?.name;
    const userId = event.participant?.identity;
    if (!room || !userId) return;
    const at = event.createdAt ? Number(event.createdAt) : this.now();
    if (event.event === "participant_joined") await this.attendance.recordJoin(room, userId, at);
    if (event.event === "participant_left") await this.attendance.recordLeave(room, userId, at);
    if (event.event === "track_published" && event.track?.type === TrackType.AUDIO && event.track.sid) {
      await this.recordAudioTrack(room, userId, event.track.sid, at);
    }
  }

  private async recordAudioTrack(room: string, identity: string, trackSid: string, at: number): Promise<void> {
    if (!this.config.recordAudio || !room.startsWith(RECORDED_ROOM_PREFIX)) return;
    const filepath = recordingPath(room, at * 1000, identity, trackSid);
    try {
      await this.recorder.recordTrack(room, trackSid, filepath);
    } catch (err) {
      // a recording that fails to start must never break the call itself; the session simply
      // has no recording, the same as when Daily's recording fails to start
      logger.warn({ err, room, trackSid }, "failed to start audio recording, ignoring");
    }
  }
}
