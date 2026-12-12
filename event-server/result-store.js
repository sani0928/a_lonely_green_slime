import { createHmac } from "node:crypto";

const pendingKey = "event:finalize:pending";
const failedKey = "event:finalize:failed";
const receiptKey = (runId) => `event:finalize:saved:${runId}`;
export const runKey = (runId) => `event:run:${runId}`;
const receiptSeconds = 120;

async function postResult(body, { finalizeUrl, internalSecret, fetchResult, timeoutMs }) {
  const signature = createHmac("sha256", internalSecret).update(body).digest("hex");
  const response = await fetchResult(finalizeUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Event-Signature": signature },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const reason = `Finalize failed: ${response.status}`;
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
      return { reason };
    }
    throw new Error(reason);
  }

  const acknowledgement = await response.json();
  if (acknowledgement.status && acknowledgement.status !== "finished") {
    return { reason: `Run status: ${acknowledgement.status}` };
  }
  if (acknowledgement.ok !== true || !Number.isFinite(acknowledgement.score)) {
    throw new Error("Invalid finalize acknowledgement");
  }
  return { score: acknowledgement.score };
}

export async function replayFailedResult(redis, runId, { finalizeUrl, internalSecret, fetchResult = fetch, timeoutMs = 5_000 }) {
  const raw = await redis.hGet(failedKey, runId);
  if (!raw) throw new Error(`No failed result for ${runId}`);
  const { body } = JSON.parse(raw);
  if (typeof body !== "string" || JSON.parse(body)?.run_id !== runId) {
    throw new Error(`Failed record ${runId} does not contain a verified result payload`);
  }
  if (await redis.hExists(pendingKey, runId)) throw new Error(`Run ${runId} still has pending work`);
  const { reason, score } = await postResult(body, { finalizeUrl, internalSecret, fetchResult, timeoutMs });
  if (reason) throw new Error(reason);

  // Remove only the entry just replayed so a changed Redis record is retained.
  const cleared = await redis.eval(`
    if redis.call('HGET', KEYS[1], ARGV[1]) ~= ARGV[2] or redis.call('HEXISTS', KEYS[4], ARGV[1]) == 1 then
      return 0
    end
    redis.call('SET', KEYS[2], ARGV[3], 'EX', ARGV[4])
    redis.call('DEL', KEYS[3])
    redis.call('HDEL', KEYS[1], ARGV[1])
    return 1
  `, {
    keys: [failedKey, receiptKey(runId), runKey(runId), pendingKey],
    arguments: [runId, raw, JSON.stringify({ score }), String(receiptSeconds)],
  });
  if (!cleared) throw new Error(`Django confirmed run ${runId}, but its Redis entry changed during replay`);
  return { score };
}

export function createResultStore(redis, {
  finalizeUrl, internalSecret, onStatus, onComplete,
  retryDelayMs = 1_000, requestTimeoutMs = 5_000, maxAttempts = 12, retryWindowMs = 300_000,
  maxCleanupAttempts = 5, fetchResult = fetch,
}) {
  const jobs = new Map();

  function complete(runId, { reason, score }) {
    jobs.delete(runId);
    if (reason) {
      console.error(`Event run ${runId} could not be saved: ${reason}`);
      onComplete(runId, { type: "save_failed" });
    } else {
      onComplete(runId, { type: "finished", result: { score } });
    }
  }

  async function save(runId, job) {
    try {
      if (!job.acknowledgement) {
        const expiresAt = job.queuedAt + retryWindowMs;
        const canPost = job.attempts < maxAttempts && expiresAt > Date.now();
        if (canPost || !job.durable) {
          const attempts = job.attempts + Number(canPost);
          await redis.hSet(pendingKey, runId, JSON.stringify({ body: job.body, queuedAt: job.queuedAt, attempts }));
          job.durable = true;
          job.attempts = attempts;
        }
        const remaining = expiresAt - Date.now();
        job.acknowledgement = canPost && remaining > 0
          ? await postResult(job.body, { finalizeUrl, internalSecret, fetchResult, timeoutMs: Math.min(requestTimeoutMs, remaining) })
          : { reason: "Finalize retry limit reached" };
      }

      const { reason, score } = job.acknowledgement;
      job.cleanupAttempts += 1;
      if (reason) {
        await redis.hSet(failedKey, runId, JSON.stringify({
          body: job.body, queuedAt: job.queuedAt, attempts: job.attempts, reason, failedAt: Date.now(),
        }));
      }
      const transaction = redis.multi();
      if (!reason) {
        // A pre-existing socket ticket can still be used for up to 60 seconds.
        transaction.set(receiptKey(runId), JSON.stringify({ score }), { EX: receiptSeconds });
      }
      await transaction.del(runKey(runId)).hDel(pendingKey, runId).exec();
    } catch (error) {
      if (job.cleanupAttempts >= maxCleanupAttempts) {
        console.error(`Redis cleanup stopped for event run ${runId}; pending work can be recovered on restart: ${error.message}`);
        return complete(runId, job.acknowledgement);
      }
      console.warn(`Could not save event run ${runId}; retrying: ${error.message}`);
      job.status = "retrying";
      onStatus(runId, job.status);
      const remaining = job.queuedAt + retryWindowMs - Date.now();
      const delay = job.durable && !job.acknowledgement && remaining > 0
        ? Math.min(job.retryDelay, remaining)
        : job.retryDelay;
      setTimeout(() => save(runId, job), delay).unref();
      job.retryDelay = Math.min(job.retryDelay * 2, 30_000);
      return;
    }

    complete(runId, job.acknowledgement);
  }

  function enqueueJob(runId, { body, queuedAt, attempts }, durable = false) {
    if (jobs.has(runId)) return;
    const job = { body, queuedAt, attempts, durable, cleanupAttempts: 0, retryDelay: retryDelayMs, status: "saving" };
    jobs.set(runId, job);
    onStatus(runId, job.status);
    void save(runId, job);
  }

  return {
    enqueue(result) {
      enqueueJob(result.run_id, { body: JSON.stringify(result), queuedAt: Date.now(), attempts: 0 });
    },
    async archiveCheckpoint(runId, checkpoint, reason) {
      const record = JSON.stringify({ kind: "checkpoint", checkpoint, reason, failedAt: Date.now() });
      // Keep the original if another process has replaced it since this read.
      return redis.eval(`
        if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
        if redis.call('HSETNX', KEYS[2], ARGV[2], ARGV[3]) == 0 then return 0 end
        redis.call('DEL', KEYS[1])
        return 1
      `, { keys: [runKey(runId), failedKey], arguments: [checkpoint, runId, record] });
    },
    status: (runId) => jobs.get(runId)?.status,
    async receipt(runId) {
      const raw = await redis.get(receiptKey(runId));
      if (raw) return { type: "finished", result: JSON.parse(raw) };
      if (await redis.hExists(failedKey, runId) || await redis.hExists(pendingKey, runId)) return { type: "save_failed" };
      return null;
    },
    async recover() {
      const pending = await redis.hGetAll(pendingKey);
      for (const [runId, raw] of Object.entries(pending)) {
        const job = JSON.parse(raw);
        enqueueJob(runId, job.body ? job : { body: raw, queuedAt: Date.now(), attempts: 0 }, true);
      }
    },
  };
}
