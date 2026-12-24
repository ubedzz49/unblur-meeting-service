import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AccessToken, TokenVerifier } from "livekit-server-sdk";
import { InMemoryAttendanceStore } from "../attendance/store.js";
import { LiveKitVideoProvider, liveKitConfigFromEnv } from "./livekit-provider.js";
import { buildApp } from "../app.js";

const CONFIG = {
  apiKey: "devkey",
  apiSecret: "a-test-secret-that-is-long-enough-1234",
  serverUrl: "http://livekit:7880",
  publicUrl: "/livekit",
  recordAudio: true,
};

function provider(now = 1_000, config = CONFIG) {
  const rooms = { createRoom: vi.fn().mockResolvedValue({}), deleteRoom: vi.fn().mockResolvedValue(undefined) };
  const attendance = new InMemoryAttendanceStore();
  const recorder = { recordTrack: vi.fn().mockResolvedValue(undefined) };
  return { lk: new LiveKitVideoProvider(config, attendance, rooms, () => now, recorder), rooms, attendance, recorder };
}

async function signedWebhook(body: object) {
  const raw = JSON.stringify(body);
  const token = new AccessToken(CONFIG.apiKey, CONFIG.apiSecret);
  token.sha256 = crypto.createHash("sha256").update(raw).digest("base64");
  return { raw, authorization: await token.toJwt() };
}

describe("liveKitConfigFromEnv", () => {
  it("needs all four settings", () => {
    expect(() => liveKitConfigFromEnv({ LIVEKIT_API_KEY: "k" })).toThrow("must all be set");
  });

  it("records audio only when LIVEKIT_RECORD_AUDIO is exactly true", () => {
    const base = { LIVEKIT_API_KEY: "k", LIVEKIT_API_SECRET: "s", LIVEKIT_URL: "http://l", LIVEKIT_PUBLIC_URL: "/l" };
    expect(liveKitConfigFromEnv(base).recordAudio).toBe(false);
    expect(liveKitConfigFromEnv({ ...base, LIVEKIT_RECORD_AUDIO: "true" }).recordAudio).toBe(true);
  });

  it("trims a trailing slash off the public URL", () => {
    expect(
      liveKitConfigFromEnv({
        LIVEKIT_API_KEY: "k",
        LIVEKIT_API_SECRET: "s",
        LIVEKIT_URL: "http://livekit:7880",
        LIVEKIT_PUBLIC_URL: "wss://lk.example/",
      }).publicUrl,
    ).toBe("wss://lk.example");
  });
});

describe("LiveKitVideoProvider", () => {
  it("creates the room and returns a provider-tagged join URL with a guest token", async () => {
    const { lk, rooms } = provider(Math.floor(Date.now() / 1000));
    const result = await lk.createRoom({ name: "resolution-abc", expiresAt: new Date(Date.now() + 3600_000) });

    expect(rooms.createRoom).toHaveBeenCalledWith(expect.objectContaining({ name: "resolution-abc" }));
    expect(result.providerRoomId).toBe("resolution-abc");
    expect(result.joinUrl.startsWith("/livekit?provider=livekit&room=resolution-abc&token=")).toBe(true);
    const claims = await new TokenVerifier(CONFIG.apiKey, CONFIG.apiSecret).verify(
      new URL(result.joinUrl, "http://x").searchParams.get("token")!,
    );
    expect(claims.sub).toMatch(/^guest-/);
    expect(claims.video).toMatchObject({ roomJoin: true, room: "resolution-abc" });
  });

  it("replaces the guest token when minting a per-user link", async () => {
    const { lk } = provider(Math.floor(Date.now() / 1000));
    const expiresAt = new Date(Date.now() + 3600_000);
    const { joinUrl } = await lk.createRoom({ name: "resolution-abc", expiresAt });
    const url = await lk.mintJoinToken("resolution-abc", joinUrl, "user-1", expiresAt);

    const tokens = new URL(url, "http://x").searchParams.getAll("token");
    expect(tokens).toHaveLength(1);
    expect((await new TokenVerifier(CONFIG.apiKey, CONFIG.apiSecret).verify(tokens[0])).sub).toBe("user-1");
  });

  it("mints a token for that user and room only, and keeps a relative URL relative", async () => {
    const { lk } = provider(Math.floor(Date.now() / 1000));
    const url = await lk.mintJoinToken(
      "resolution-abc",
      "/livekit?provider=livekit&room=resolution-abc",
      "user-1",
      new Date(Date.now() + 3600_000),
    );

    expect(url.startsWith("/livekit?provider=livekit&room=resolution-abc&token=")).toBe(true);
    const claims = await new TokenVerifier(CONFIG.apiKey, CONFIG.apiSecret).verify(new URL(url, "http://x").searchParams.get("token")!);
    expect(claims.sub).toBe("user-1");
    expect(claims.video).toMatchObject({ roomJoin: true, room: "resolution-abc", canUpdateOwnMetadata: true });
  });

  it("treats deleting a room LiveKit already closed as done", async () => {
    const { lk, rooms } = provider();
    rooms.deleteRoom.mockRejectedValue(new Error("requested room does not exist: not found"));
    await expect(lk.endRoom("gone")).resolves.toBeUndefined();
  });

  it("adds up attendance from signed join and leave webhooks", async () => {
    const { lk } = provider(1_000);
    const room = { name: "resolution-abc" };
    const participant = { identity: "user-1" };

    for (const [event, createdAt] of [
      ["participant_joined", 100],
      ["participant_left", 400],
      ["participant_joined", 500],
    ] as const) {
      const { raw, authorization } = await signedWebhook({ event, room, participant, createdAt });
      await lk.handleWebhook(raw, authorization);
    }

    // 300 s for the first stint, plus 500 s since rejoining at 500 (now is 1000)
    expect(await lk.getAttendedSeconds("resolution-abc", "user-1")).toBe(800);
    expect(await lk.getAttendedSeconds("resolution-abc", "someone-else")).toBe(0);
  });

  it("records each published audio track of a resolution room to its own file", async () => {
    const { lk, recorder } = provider();
    const { raw, authorization } = await signedWebhook({
      event: "track_published",
      room: { name: "resolution-abc" },
      participant: { identity: "user-1" },
      track: { sid: "TR_audio1", type: "AUDIO" },
      createdAt: 700,
    });
    await lk.handleWebhook(raw, authorization);

    expect(recorder.recordTrack).toHaveBeenCalledWith(
      "resolution-abc",
      "TR_audio1",
      "recordings/resolution-abc/700000-user-1-TR_audio1.ogg",
    );
  });

  it("never records video tracks, seminar or GD rooms, or anything when recording is off", async () => {
    const cases = [
      { config: CONFIG, room: "resolution-abc", type: "VIDEO" },
      { config: CONFIG, room: "seminar-abc", type: "AUDIO" },
      { config: CONFIG, room: "gd-abc", type: "AUDIO" },
      { config: { ...CONFIG, recordAudio: false }, room: "resolution-abc", type: "AUDIO" },
    ];
    for (const c of cases) {
      const { lk, recorder } = provider(1_000, c.config);
      const { raw, authorization } = await signedWebhook({
        event: "track_published",
        room: { name: c.room },
        participant: { identity: "user-1" },
        track: { sid: "TR_1", type: c.type },
      });
      await lk.handleWebhook(raw, authorization);
      expect(recorder.recordTrack).not.toHaveBeenCalled();
    }
  });

  it("keeps the call going when the recorder fails", async () => {
    const { lk, recorder } = provider();
    recorder.recordTrack.mockRejectedValue(new Error("no egress worker available"));
    const { raw, authorization } = await signedWebhook({
      event: "track_published",
      room: { name: "resolution-abc" },
      participant: { identity: "user-1" },
      track: { sid: "TR_1", type: "AUDIO" },
    });
    await expect(lk.handleWebhook(raw, authorization)).resolves.toBeUndefined();
  });

  it("rejects a webhook whose body doesn't match its signature", async () => {
    const { lk } = provider();
    const { authorization } = await signedWebhook({ event: "participant_joined" });
    await expect(lk.handleWebhook(JSON.stringify({ event: "participant_left" }), authorization)).rejects.toThrow();
  });
});

describe("POST /webhooks/livekit", () => {
  it("records a signed event and rejects an unsigned one", async () => {
    const { lk } = provider(1_000);
    const app = buildApp(lk, "internal-token");
    const { raw, authorization } = await signedWebhook({
      event: "participant_joined",
      room: { name: "r" },
      participant: { identity: "u" },
      createdAt: 900,
    });

    const ok = await app.inject({
      method: "POST",
      url: "/webhooks/livekit",
      headers: { "content-type": "application/webhook+json", authorization },
      payload: raw,
    });
    expect(ok.statusCode).toBe(200);
    expect(await lk.getAttendedSeconds("r", "u")).toBe(100);

    const forged = await app.inject({
      method: "POST",
      url: "/webhooks/livekit",
      headers: { "content-type": "application/webhook+json" },
      payload: raw,
    });
    expect(forged.statusCode).toBe(401);
  });

  it("404s when LiveKit isn't the configured provider", async () => {
    const app = buildApp(undefined, "internal-token");
    const res = await app.inject({
      method: "POST",
      url: "/webhooks/livekit",
      headers: { "content-type": "application/webhook+json" },
      payload: "{}",
    });
    expect(res.statusCode).toBe(404);
  });
});
