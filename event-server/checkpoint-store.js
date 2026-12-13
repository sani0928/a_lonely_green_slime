import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { EventGameCore } from "./game-core.js";
import { runKey } from "./result-store.js";

const compress = promisify(gzip);
const decompress = promisify(gunzip);

export async function persistGame(redis, game, version = 1) {
  const revision = ++game.checkpointRevision;
  const checkpoint = {
    seed: game.core.seed,
    pauseUsed: game.pauseUsed,
    reconnectUntil: game.reconnectUntil,
    startedAt: game.startedAt,
    lastInputSequence: game.lastInputSequence,
    savedAt: Date.now(),
    stateGzip: (await compress(game.core.serializeCheckpoint(version), { level: 1 })).toString("base64"),
  };
  if (game.finalizing || game.checkpointRevision !== revision) return;
  await redis.set(runKey(game.runId), JSON.stringify(checkpoint), { EX: 3_900 });
}

export async function restoreCheckpoint(redis, results, ticket, recovering, Reader = EventGameCore) {
  const runId = ticket.run_id;
  const saved = await redis.get(runKey(runId));
  if (!saved && ticket.resume) return null;
  try {
    const restored = saved === null ? null : JSON.parse(saved);
    if (saved !== null && (!restored || typeof restored !== "object" || Array.isArray(restored))) {
      throw new Error("Invalid event checkpoint envelope");
    }
    const compressed = restored && Object.hasOwn(restored, "stateGzip");
    if (!compressed && restored && Object.hasOwn(restored, "state")) {
      if (!restored.state || restored.state.version !== undefined ||
          !Number.isFinite(restored.state.score) || !Number.isFinite(restored.state.elapsed)) {
        throw new Error("Invalid legacy event snapshot");
      }
      return { restored, legacy: true };
    }
    if (!compressed && restored && Object.hasOwn(restored, "savedAt")) throw new Error("Missing event checkpoint state");
    if (recovering && !compressed) return null;
    const state = compressed
      ? JSON.parse(await decompress(Buffer.from(restored.stateGzip, "base64")))
      : null;
    if (compressed && !state) throw new Error("Missing event checkpoint state");
    const core = new Reader(restored?.seed || ticket.seed, state);
    if (core.compatibilityTransition) console.info(`Restored event run ${runId}: ${core.compatibilityTransition}`);
    return { restored, core };
  } catch (error) {
    if (saved === null) throw error;
    console.error(`Could not restore event run ${runId}: ${error.message}`);
    const archived = await results.archiveCheckpoint(runId, saved, error.message);
    return archived ? { finalMessage: { type: "save_failed" } } : null;
  }

}
