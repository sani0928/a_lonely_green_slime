export { createSeededRandom } from "./rng.js";

export function randomFrom(scene) {
  return typeof scene?.random === "function" ? scene.random : Math.random;
}

export function randomInt(scene, min, max) {
  const lower = Math.ceil(Math.min(min, max));
  const upper = Math.floor(Math.max(min, max));
  return lower + Math.floor(randomFrom(scene)() * (upper - lower + 1));
}
