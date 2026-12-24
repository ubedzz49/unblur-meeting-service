import { Redis } from "ioredis";

// Per-user call attendance, built from the video provider's join/leave webhooks. Daily keeps
// this history itself (see DailyVideoProvider.getAttendedSeconds); a self-hosted LiveKit server
// does not, so meeting-service records it here. Each user's total counts every join/leave pair,
// plus the time since their last join if they are still in the call.
export interface AttendanceStore {
  recordJoin(room: string, userId: string, atSeconds: number): Promise<void>;
  recordLeave(room: string, userId: string, atSeconds: number): Promise<void>;
  attendedSeconds(room: string, userId: string, nowSeconds: number): Promise<number>;
}

// kept a while past any session's end so a late payout calculation still finds it
const RETENTION_SECONDS = 30 * 24 * 60 * 60;

export class RedisAttendanceStore implements AttendanceStore {
  constructor(private readonly redis: Redis) {}

  private key(room: string, userId: string): string {
    return `attendance:${room}:${userId}`;
  }

  async recordJoin(room: string, userId: string, atSeconds: number): Promise<void> {
    const key = this.key(room, userId);
    // HSETNX so a duplicate join event can't move an open session's start time
    await this.redis.multi().hsetnx(key, "openSince", String(atSeconds)).expire(key, RETENTION_SECONDS).exec();
  }

  async recordLeave(room: string, userId: string, atSeconds: number): Promise<void> {
    const key = this.key(room, userId);
    const openSince = await this.redis.hget(key, "openSince");
    if (openSince === null) return;
    const seconds = Math.max(0, atSeconds - Number(openSince));
    await this.redis.multi().hincrby(key, "total", seconds).hdel(key, "openSince").expire(key, RETENTION_SECONDS).exec();
  }

  async attendedSeconds(room: string, userId: string, nowSeconds: number): Promise<number> {
    const { total, openSince } = await this.redis.hgetall(this.key(room, userId));
    const closed = Number(total ?? 0);
    const open = openSince ? Math.max(0, nowSeconds - Number(openSince)) : 0;
    return closed + open;
  }
}

export class InMemoryAttendanceStore implements AttendanceStore {
  private entries = new Map<string, { total: number; openSince?: number }>();

  async recordJoin(room: string, userId: string, atSeconds: number): Promise<void> {
    const key = `${room}:${userId}`;
    const entry = this.entries.get(key) ?? { total: 0 };
    if (entry.openSince === undefined) entry.openSince = atSeconds;
    this.entries.set(key, entry);
  }

  async recordLeave(room: string, userId: string, atSeconds: number): Promise<void> {
    const entry = this.entries.get(`${room}:${userId}`);
    if (!entry || entry.openSince === undefined) return;
    entry.total += Math.max(0, atSeconds - entry.openSince);
    entry.openSince = undefined;
  }

  async attendedSeconds(room: string, userId: string, nowSeconds: number): Promise<number> {
    const entry = this.entries.get(`${room}:${userId}`);
    if (!entry) return 0;
    return entry.total + (entry.openSince !== undefined ? Math.max(0, nowSeconds - entry.openSince) : 0);
  }
}

export function buildRedisClient(env: NodeJS.ProcessEnv = process.env): Redis {
  return new Redis({
    host: env.REDIS_HOST,
    port: Number(env.REDIS_PORT ?? 6379),
    password: env.REDIS_AUTH_TOKEN,
    tls: env.REDIS_TLS === "true" ? {} : undefined,
  });
}
