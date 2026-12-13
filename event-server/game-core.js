import { Simulation, REMOTE_LIMITS } from "../src/core/sim/index.js";
import { checkpoint, decodeInput, inputMask } from "../src/core/sim/checkpoint.js";
import { resultFromSnapshot } from "../src/core/sim/view.js";

// Keep the existing server API and wire format while sharing the simulation.
export class EventGameCore extends Simulation {
  constructor(seed, restored = null, writeVersion = 2) {
    // A read-first rollback must keep the rules of runs already on the newer format.
    const storedVersion = restored?.version === 4 || restored?.version === 3 ? restored.version : 2;
    const engineVersion = Math.max(storedVersion, writeVersion) - 1;
    super({ seed, mode: "event", restored, engineVersion });
  }

  setInput(input) {
    this.input = decodeInput(inputMask(input));
  }

  tick(dt) {
    this.step(inputMask(this.input), dt);
    // The S3 server does not stream events or record replays.
    this.drainEvents();
  }

  choose(choice) {
    const { accepted, seq } = this.enqueue({ type: "choose", choice });
    if (!accepted) return false;
    this.flushCommands();
    return this.drainEvents().some(event => event.seq === seq && event.status === "applied");
  }

  snapshot() { return this.view(REMOTE_LIMITS); }

  static resultFromSnapshot(state, elapsed) {
    return resultFromSnapshot(state, elapsed);
  }

  result() {
    return resultFromSnapshot(this.resultState(), this.elapsed);
  }

  serializeCheckpoint(version = this.engineVersion === 1 ? 1 : this.engineVersion + 1) {
    return JSON.stringify(checkpoint(this, version));
  }
}
