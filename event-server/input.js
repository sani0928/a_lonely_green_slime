const inputIntervalMs = 20;
const directions = ["up", "down", "left", "right"];

// A heartbeat and a key change can arrive in the same frame. Keep only the
// newest valid key state until the rate limit allows the next application.
export function receiveInput(game, { sequence, keys }, now) {
  if (!Number.isSafeInteger(sequence) || sequence <= (game.pendingInput?.sequence ?? game.lastInputSequence)) return;
  if (!keys || typeof keys !== "object" || Array.isArray(keys) ||
      Object.keys(keys).some(key => !directions.includes(key) || typeof keys[key] !== "boolean")) return;
  game.pendingInput = { sequence, keys };
  flushInput(game, now);
}

export function flushInput(game, now) {
  const input = game.pendingInput;
  if (!input || now - game.lastInputAt < inputIntervalMs) return;
  game.pendingInput = null;
  game.lastInputAt = now;
  game.lastInputSequence = input.sequence;
  game.core.setInput(input.keys);
}

export function clearInput(game) {
  game.pendingInput = null;
  game.core.setInput({});
}
