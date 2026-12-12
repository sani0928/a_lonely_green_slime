import { createClient } from "redis";
import { replayFailedResult } from "./result-store.js";

const [runId, ...extra] = process.argv.slice(2);
const redisUrl = process.env.EVENT_REDIS_URL || process.env.REDIS_URL;
const finalizeUrl = process.env.EVENT_FINALIZE_URL;
const internalSecret = process.env.EVENT_INTERNAL_SECRET;

if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(runId) || extra.length) {
  console.error("Usage: node replay-result.js <run UUID>");
  process.exitCode = 1;
} else if (!redisUrl || !finalizeUrl || !internalSecret) {
  console.error("EVENT_REDIS_URL, EVENT_FINALIZE_URL, and EVENT_INTERNAL_SECRET are required.");
  process.exitCode = 1;
} else {
  const redis = createClient({
    url: redisUrl,
    socket: { connectTimeout: 5_000, socketTimeout: 10_000, reconnectStrategy: false },
    disableOfflineQueue: true,
  });
  redis.on("error", (error) => console.error("Event Redis error:", error.message));
  try {
    await redis.connect();
    const { score } = await replayFailedResult(redis, runId.toLowerCase(), { finalizeUrl, internalSecret });
    console.log(`Django confirmed event run ${runId} with score ${score}.`);
  } catch (error) {
    console.error(`Replay did not complete: ${error.message}`);
    process.exitCode = 1;
  } finally {
    if (redis.isOpen) redis.destroy();
  }
}
