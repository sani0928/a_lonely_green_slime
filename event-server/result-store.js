import { createHmac } from "node:crypto";

const pendingKey = "event:finalize:pending";
const failedKey = "event:finalize:failed";
const receiptKey = (runId) => `event:finalize:saved:${runId}`;
export const runKey = (runId) => `event:run:${runId}`;

export function createResultStore(redis, {
  finalizeUrl, internalSecret, onStatus, onComplete,
  retryDelayMs = 1_000, requestTimeoutMs = 5_000, maxAttempts = 12, retryWindowMs = 300_000, fetchResult = fetch,
}) {
  const jobs = new Map();

  async function post(job, remaining) {
    const signature = createHmac("sha256", internalSecret).update(job.body).digest("hex");
    const response = await fetchResult(finalizeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Event-Signature": signature },
      body: job.body,
      signal: AbortSignal.timeout(Math.min(requestTimeoutMs, remaining)),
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

  async function save(runId, job) {
    try {
      if (!job.acknowledgement) {
        const expiresAt = job.queuedAt + retryWindowMs;
        if (job.attempts >= maxAttempts || expiresAt <= Date.now()) {
          job.acknowledgement = { reason: "Finalize retry limit reached" };
        } else {
          const attempts = job.attempts + 1;
          await redis.hSet(pendingKey, runId, JSON.stringify({ body: job.body, queuedAt: job.queuedAt, attempts }));
          job.attempts = attempts;
          const remaining = expiresAt - Date.now();
          job.acknowledgement = remaining > 0 ? await post(job, remaining) : { reason: "Finalize retry limit reached" };
        }
      }

      const { reason, score } = job.acknowledgement;
      const transaction = redis.multi();
      if (reason) {
        transaction.hSet(failedKey, runId, JSON.stringify({
          body: job.body, queuedAt: job.queuedAt, attempts: job.attempts, reason, failedAt: Date.now(),
        }));
      } else {
        // A pre-existing socket ticket can still be used for up to 60 seconds.
        transaction.set(receiptKey(runId), JSON.stringify({ score }), { EX: 120 });
      }
      await transaction.del(runKey(runId)).hDel(pendingKey, runId).exec();
    } catch (error) {
      console.warn(`Could not save event run ${runId}; retrying: ${error.message}`);
      job.status = "retrying";
      onStatus(runId, job.status);
      const remaining = job.queuedAt + retryWindowMs - Date.now();
      const delay = job.acknowledgement ? job.retryDelay : Math.max(1, Math.min(job.retryDelay, remaining));
      setTimeout(() => save(runId, job), delay).unref();
      job.retryDelay = Math.min(job.retryDelay * 2, 30_000);
      return;
    }

    jobs.delete(runId);
    if (job.acknowledgement.reason) {
      console.error(`Event run ${runId} could not be saved: ${job.acknowledgement.reason}`);
      onComplete(runId, { type: "save_failed" });
      return;
    }
    onComplete(runId, { type: "finished", result: { score: job.acknowledgement.score } });
  }

  function enqueueJob(runId, { body, queuedAt, attempts }) {
    if (jobs.has(runId)) return;
    const job = { body, queuedAt, attempts, retryDelay: retryDelayMs, status: "saving" };
    jobs.set(runId, job);
    onStatus(runId, job.status);
    void save(runId, job);
  }

  return {
    enqueue(result) {
      enqueueJob(result.run_id, { body: JSON.stringify(result), queuedAt: Date.now(), attempts: 0 });
    },
    status: (runId) => jobs.get(runId)?.status,
    async receipt(runId) {
      const raw = await redis.get(receiptKey(runId));
      if (raw) return { type: "finished", result: JSON.parse(raw) };
      if (await redis.hGet(failedKey, runId)) return { type: "save_failed" };
      return null;
    },
    async recover() {
      const pending = await redis.hGetAll(pendingKey);
      for (const [runId, raw] of Object.entries(pending)) {
        const job = JSON.parse(raw);
        enqueueJob(runId, job.body ? job : { body: raw, queuedAt: Date.now(), attempts: 0 });
      }
    },
  };
}
