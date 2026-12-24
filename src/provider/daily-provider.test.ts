import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DailyVideoProvider, recordingModeFromEnv } from "./daily-provider.js";

// regression: createRoom used to return Daily's own `id` field as providerRoomId, but Daily's
// DELETE /v1/rooms/:name endpoint takes the room's *name*, not that id -- every real endRoom()
// call silently 404'd ("room '<id>' not found") in production because of this mismatch. Caught
// live (a real room created via /internal/rooms was confirmed via Daily's own API to still exist
// after a "successful" /internal/rooms/:id/end call). No test had ever exercised
// DailyVideoProvider directly against a mocked fetch -- FakeVideoProvider hid the bug entirely.
describe("DailyVideoProvider", () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.DAILY_API_KEY;

  beforeEach(() => {
    process.env.DAILY_API_KEY = "test-key";
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env.DAILY_API_KEY = originalKey;
  });

  it("returns the room's name as providerRoomId, not Daily's own internal id", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "daily-internal-uuid-not-a-name", url: "https://unblur.daily.co/my-room-name" }),
    }) as unknown as typeof fetch;

    const provider = new DailyVideoProvider();
    const result = await provider.createRoom({ name: "my-room-name", expiresAt: new Date(Date.now() + 60000) });

    expect(result.providerRoomId).toBe("my-room-name");
    expect(result.providerRoomId).not.toBe("daily-internal-uuid-not-a-name");
    expect(result.joinUrl).toBe("https://unblur.daily.co/my-room-name");
  });

  it("enables cloud recording on every room (Version 5 -- every session is recorded automatically)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "x", url: "https://unblur.daily.co/my-room-name" }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const provider = new DailyVideoProvider();
    await provider.createRoom({ name: "my-room-name", expiresAt: new Date(Date.now() + 60000) });

    const [, options] = fetchMock.mock.calls[0];
    const body = JSON.parse(options.body as string);
    expect(body.properties.enable_recording).toBe("cloud");
  });

  // regression: without an explicit "public" privacy, a room falls back to the org dashboard's
  // own default, which isn't guaranteed to be public -- and with the prejoin UI left on, a user
  // who already clicked our own "Join session" button then has to click *again* inside Daily's
  // own camera/mic-check screen, which reads as the whole page being stuck, not a real step.
  it("creates every room public with the prejoin screen disabled", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "x", url: "https://unblur.daily.co/my-room-name" }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const provider = new DailyVideoProvider();
    await provider.createRoom({ name: "my-room-name", expiresAt: new Date(Date.now() + 60000) });

    const [, options] = fetchMock.mock.calls[0];
    const body = JSON.parse(options.body as string);
    // regression: privacy is a top-level field on Daily's room object, not a "properties"
    // sub-field -- nesting it under properties 400s with "invalid property name 'privacy'"
    // (confirmed against the real Daily API, not just this mock), which broke every accept in
    // production until this test actually asserted the real shape instead of a guessed one.
    expect(body.privacy).toBe("public");
    expect(body.properties.enable_prejoin_ui).toBe(false);
  });

  it("endRoom calls DELETE on the room name (the providerRoomId createRoom returned)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock as unknown as typeof fetch;

    const provider = new DailyVideoProvider();
    await provider.endRoom("my-room-name");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.daily.co/v1/rooms/my-room-name",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("createRoom throws with Daily's error body on a non-ok response", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => '{"error":"invalid-request"}',
    }) as unknown as typeof fetch;

    const provider = new DailyVideoProvider();
    await expect(provider.createRoom({ name: "x", expiresAt: new Date() })).rejects.toThrow(
      /daily create room failed: 400/,
    );
  });

  it("endRoom throws with Daily's error body on a non-ok response", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      text: async () => '{"error":"not-found"}',
    }) as unknown as typeof fetch;

    const provider = new DailyVideoProvider();
    await expect(provider.endRoom("gone-room")).rejects.toThrow(/daily end room failed: 404/);
  });

  it("throws clearly if DAILY_API_KEY is unset", async () => {
    delete process.env.DAILY_API_KEY;
    const provider = new DailyVideoProvider();
    await expect(provider.createRoom({ name: "x", expiresAt: new Date() })).rejects.toThrow(/DAILY_API_KEY/);
  });

  it("mintJoinToken appends the token to the room's own base joinUrl", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ token: "abc123" }),
    }) as unknown as typeof fetch;

    const provider = new DailyVideoProvider();
    const url = await provider.mintJoinToken(
      "my-room-name",
      "https://unblur.daily.co/my-room-name",
      "user-1",
      new Date(Date.now() + 60_000),
    );

    expect(url).toBe("https://unblur.daily.co/my-room-name?t=abc123");
  });

  it("mintJoinToken throws with Daily's error body on a non-ok response", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => '{"error":"invalid-request"}',
    }) as unknown as typeof fetch;

    const provider = new DailyVideoProvider();
    await expect(
      provider.mintJoinToken("room", "https://unblur.daily.co/room", "user-1", new Date()),
    ).rejects.toThrow(/daily mint meeting token failed: 400/);
  });

  it("getAttendedSeconds sums this user's duration across every participant session in the room", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { participants: [{ user_id: "user-1", duration: 600 }, { user_id: "user-2", duration: 900 }] },
          { participants: [{ user_id: "user-1", duration: 300 }] },
        ],
      }),
    }) as unknown as typeof fetch;

    const provider = new DailyVideoProvider();
    const seconds = await provider.getAttendedSeconds("room", "user-1");
    expect(seconds).toBe(900);
  });

  it("getAttendedSeconds throws with Daily's error body on a non-ok response", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      text: async () => '{"error":"not-found"}',
    }) as unknown as typeof fetch;

    const provider = new DailyVideoProvider();
    await expect(provider.getAttendedSeconds("room", "user-1")).rejects.toThrow(/daily get meetings failed: 404/);
  });

  it("startRecording posts to the room's recordings/start endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock as unknown as typeof fetch;

    const provider = new DailyVideoProvider();
    await provider.startRecording("my-room-name");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.daily.co/v1/rooms/my-room-name/recordings/start",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("startRecording treats an 'already recording' error as a no-op", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => '{"error":"invalid-request-error","info":"room is already recording"}',
    }) as unknown as typeof fetch;

    const provider = new DailyVideoProvider();
    await expect(provider.startRecording("my-room-name")).resolves.toBeUndefined();
  });

  it("startRecording throws on a genuine non-ok response", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      text: async () => '{"error":"not-found"}',
    }) as unknown as typeof fetch;

    const provider = new DailyVideoProvider();
    await expect(provider.startRecording("gone-room")).rejects.toThrow(/daily start recording failed: 404/);
  });
});

describe("DailyVideoProvider recording mode", () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.DAILY_API_KEY;

  beforeEach(() => {
    process.env.DAILY_API_KEY = "test-key";
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env.DAILY_API_KEY = originalKey;
  });

  it("defaults to cloud and accepts off, case-insensitively", () => {
    expect(recordingModeFromEnv({})).toBe("cloud");
    expect(recordingModeFromEnv({ DAILY_RECORDING_MODE: "OFF" })).toBe("off");
  });

  it("rejects an unknown recording mode", () => {
    expect(() => recordingModeFromEnv({ DAILY_RECORDING_MODE: "local" })).toThrow('must be "cloud" or "off"');
  });

  it("leaves enable_recording out of the room when recording is off (Daily free plan)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "x", url: "https://unblur.daily.co/r" }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await new DailyVideoProvider("off").createRoom({ name: "r", expiresAt: new Date(Date.now() + 60000) });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.properties).not.toHaveProperty("enable_recording");
    // transcription storage is allowed on the free plan and stays on
    expect(body.properties.enable_transcription_storage).toBe(true);
  });

  it("never calls Daily to start a recording when recording is off", async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    await new DailyVideoProvider("off").startRecording("r");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still starts recordings in cloud mode", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => "" });
    global.fetch = fetchMock as unknown as typeof fetch;
    await new DailyVideoProvider("cloud").startRecording("r");
    expect(fetchMock.mock.calls[0][0]).toContain("/rooms/r/recordings/start");
  });
});
