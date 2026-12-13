import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createSim } from "../src/core/sim/index.js";

// Optional argument: an extracted S3a tree (package.json and src/core).
// Otherwise compare against the S3 rules retained for read-first deployment.
const baseline = process.argv[2]
  ? (await import(pathToFileURL(resolve(process.argv[2], "src/core/sim/index.js")))).createSim
  : createSim;
const options = { seed: "600-enemies", mode: "event" };
const source = baseline({ ...options, engineVersion: 1 });
for (let i = 0; i < 600; i++) {
  source.spawnEnemy();
  Object.assign(source.enemies[i], {
    x: 850 + (i % 30) * 50, y: 1100 + Math.floor(i / 30) * 50, aggro: true,
  });
}
const restored = { ...source.serialize(), tick: 12000, elapsed: 600 };
const times = [[], []];
for (let sample = -30; sample < 100; sample++) {
  // Alternate execution order. Restore the same positions outside the timed region.
  for (const index of sample % 2 ? [1, 0] : [0, 1]) {
    const sim = index ? createSim({ ...options, restored }) : baseline({ ...options, engineVersion: 1, restored });
    const start = performance.now();
    sim.step(0);
    const ms = performance.now() - start;
    if (sample >= 0) times[index].push(ms);
  }
}
for (const [index, samples] of times.entries()) {
  samples.sort((a, b) => a - b);
  const name = index ? "S4a" : process.argv[2] ? "S3a" : "S3 compatibility";
  console.log(`${name}: 600 enemies, one tick, median ${samples[49].toFixed(3)} ms, p95 ${samples[94].toFixed(3)} ms`);
}
if (times[1][49] > times[0][49]) console.warn("Warning: S4a median tick time regressed.");
