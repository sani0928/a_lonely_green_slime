import { createClient } from "redis";
import { balanceHash } from "../src/core/balance.js";
import { readCheckpoint } from "../src/core/sim/checkpoint.js";
import { decodeCheckpoint } from "./checkpoint-store.js";

const currentHash = balanceHash();

async function classify(raw) {
  if (raw === null) return "disappeared";
  try {
    const { restored, state, legacy } = await decodeCheckpoint(raw);
    if (legacy) return "legacy";
    if (!state) {
      // Django reserves a run before the first WebSocket connection.
      return typeof restored.seed === "string" && restored.seed && Number.isFinite(restored.startedAt)
        && Object.keys(restored).length === 2 ? "reservations" : "invalid";
    }
    if (state.version === 1) return "v1";
    if (![2, 3].includes(state.version)) return Number.isInteger(state.version) ? "unknown" : "invalid";
    readCheckpoint(state, currentHash);
    return state.version === 3 ? "v3" : "v2";
  } catch {
    return "invalid";
  }
}

async function scan(redis) {
  const counts = { v1: 0, v2: 0, v3: 0, reservations: 0, legacy: 0, disappeared: 0, unknown: 0, invalid: 0 };
  const seen = new Set();
  for await (const keys of redis.scanIterator({ MATCH: "event:run:*", COUNT: 100 })) {
    for (const key of keys) {
      if (seen.has(key)) continue; // SCAN may return a key more than once.
      seen.add(key);
      const raw = await redis.get(key);
      counts[await classify(raw)]++;
    }
  }
  return counts;
}

const url = process.env.EVENT_REDIS_URL || process.env.REDIS_URL;
if (!url) {
  console.error("EVENT_REDIS_URL or REDIS_URL is required.");
  process.exitCode = 1;
} else {
  let redis;
  try {
    redis = createClient({
      url, disableOfflineQueue: true,
      socket: { connectTimeout: 5_000, socketTimeout: 10_000, reconnectStrategy: false },
    });
    redis.on("error", () => console.error("Redis connection error during checkpoint scan."));
    await redis.connect();
    const counts = await scan(redis);
    console.log(JSON.stringify(counts));
    if (counts.invalid || counts.unknown) process.exitCode = 1;
    else if (counts.v1) process.exitCode = 2;
  } catch {
    console.error("Checkpoint scan incomplete. Check the Redis URL, connection and key types.");
    process.exitCode = 1;
  } finally {
    if (redis?.isOpen) redis.destroy();
  }
}
