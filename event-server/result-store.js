import { createHmac } from "node:crypto";

const pendingKey = "event:finalize:pending";
const receiptKey = (runId) => `event:finalize:saved:${runId}`;
export const runKey = (runId) => `event:run:${runId}`;

export function createResultStore(redis, {
  finalizeUrl, internalSecret, onStatus, onSaved,
  retryDelayMs = 1_000, requestTimeoutMs = 5_000, fetchResult = fetch,
}) {
  const jobs = new Map();

  async function save(runId, job) {
    try {
      if (!job.persisted) {
        await redis.hSet(pendingKey, runId, job.body);
        job.persisted = true;
      }
      const signature = createHmac("sha256", internalSecret).update(job.body).digest("hex");
      const response = await fetchResult(finalizeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Event-Signature": signature },
        body: job.body,
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      if (!response.ok) throw new Error(`Finalize failed: ${response.status}`);
      // Keep a receipt longer than the lifetime of a ticket already minted by Django.
      await redis.multi()
        .set(receiptKey(runId), JSON.stringify({ score: job.result.score }), { EX: 120 })
        .del(runKey(runId))
        .hDel(pendingKey, runId)
        .exec();
    } catch (error) {
      console.warn(`Could not save event run ${runId}; retrying: ${error.message}`);
      onStatus(runId, "retrying");
      job.status = "retrying";
      setTimeout(() => save(runId, job), job.retryDelay).unref();
      job.retryDelay = Math.min(job.retryDelay * 2, 30_000);
      return;
    }
    jobs.delete(runId);
    onSaved(runId, job.result);
  }

  function enqueue(result, body = JSON.stringify(result), persisted = false) {
    if (jobs.has(result.run_id)) return;
    const job = { result, body, persisted, retryDelay: retryDelayMs, status: "saving" };
    jobs.set(result.run_id, job);
    onStatus(result.run_id, job.status);
    void save(result.run_id, job);
  }

  return {
    enqueue,
    status: (runId) => jobs.get(runId)?.status,
    async receipt(runId) {
      const raw = await redis.get(receiptKey(runId));
      return raw ? JSON.parse(raw) : null;
    },
    async recover() {
      const pending = await redis.hGetAll(pendingKey);
      for (const body of Object.values(pending)) enqueue(JSON.parse(body), body, true);
    },
  };
}
