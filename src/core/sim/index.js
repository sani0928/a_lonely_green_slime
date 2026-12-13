import { BALANCE, S3_BALANCE, balanceHash, deepFreeze } from "../balance.js";
import { enemySpeedFactorAt } from "../enemyRules.js";
import { createSeededRandom } from "../rng.js";
import { createRunState } from "../runState.js";
import { applyUpgradeChoice } from "../upgradeRules.js";
import { canonicalV1, canonicalV2, canonicalV3 } from "./canonical.js";
import { checkpoint, decodeInput, readCheckpoint, restoreState } from "./checkpoint.js";
import { ENGINE_VERSION } from "./compat.js";
import { SimulationRules } from "./step.js";
import { projectState, REMOTE_LIMITS, resultFromSnapshot } from "./view.js";

export { ENGINE_VERSION, REMOTE_LIMITS };

const EXTERNAL_REASONS = ["wallclock", "reconnect_expired", "second_disconnect", "abandoned"];

export function createSim(options) {
  return new Simulation(options);
}

// S3 uses the existing event rules for both drivers. No choice pause until S4c.
export class Simulation extends SimulationRules {
  #balance;
  #hash;
  #mode;
  #engine;
  #transition = null;
  #tick = 0;
  #endReason = null;
  #commands = [];
  #events = [];
  #seq = 0;

  constructor({ seed, mode = "regular", engineVersion = ENGINE_VERSION,
    balance = engineVersion === 1 ? S3_BALANCE : BALANCE, restored = null }) {
    super();
    if (mode !== "regular" && mode !== "event") throw new Error(`Unsupported simulation mode: ${mode}`);
    this.#mode = mode;
    if (![1, 2, ENGINE_VERSION].includes(engineVersion)) throw new Error("Unsupported engine version");
    this.#engine = engineVersion;
    this.#balance = balance === BALANCE || balance === S3_BALANCE ? balance : deepFreeze(structuredClone(balance));
    this.#hash = balanceHash(this.balance);
    const saved = restored === null ? null : readCheckpoint(restored, this.balanceHash, engineVersion, this.balance.TICK_HZ);
    this.random = createSeededRandom(seed, saved?.state.randomState);
    this.seed = seed;
    const runState = createRunState(this.balance);
    this.elapsed = runState.elapsedTime;
    this.score = runState.score;
    this.killCount = runState.killCount;
    this.player = { ...runState.player };
    this.cells = { ...runState.cells };
    this.input = { up: false, down: false, left: false, right: false };
    this.enemies = [];
    this.enemyProjectiles = [];
    this.cellProjectiles = [];
    this.coins = [];
    this.items = [];
    this.nextItemKillThreshold = this.balance.INITIAL_ITEM_KILL_THRESHOLD;
    this.nextEnemyId = 1;
    this.nextEntityId = 1;
    this.spawnAccumulator = 0;
    this.finished = false;
    this.pendingChoice = null;
    this.attackUpgradeCount = 0;
    if (this.engineVersion >= 2) this.nextShooterSpawnTick = null;
    if (saved) {
      restoreState(this, saved.state);
      this.#tick = saved.state.tick;
      this.#transition = saved.transition;
      if (this.engineVersion >= 2) {
        this.elapsed = this.gameTick / this.balance.TICK_HZ;
        if (restored.version >= 3) {
          this.nextShooterSpawnTick = saved.state.nextShooterSpawnTick;
        } else {
          // S3 stored unscaled speed. Freeze its effective value once, without
          // consuming RNG. The first eligible spawn starts the shooter clock.
          const factor = enemySpeedFactorAt(this.elapsed, this.balance);
          for (const enemy of this.enemies) {
            if (!Number.isFinite(enemy.speed)) throw new Error("Invalid event checkpoint enemy speed");
            enemy.speed = Math.round(enemy.speed * factor);
          }
        }
      }
      if (this.engineVersion === 3 && restored.version < 4) {
        // Old coins have no birth time. Start their lifetime at the restore boundary.
        for (const coin of this.coins) coin.spawnTick = this.gameTick;
        for (const enemy of this.enemies) {
          delete enemy.knockbackUntil;
          enemy.knockbackUntilTick = 0;
        }
      }
      if (this.finished) this.#endReason = this.internalReason() ?? "wallclock";
    }
  }

  get mode() { return this.#mode; }
  get engineVersion() { return this.#engine; }
  get balance() { return this.#balance; }
  get balanceHash() { return this.#hash; }
  get compatibilityTransition() { return this.#transition; }
  get stepTick() { return this.#tick; }
  get gameTick() { return this.#tick; }
  get endReason() { return this.#endReason; }

  internalReason() {
    if (this.player.hp <= 0) return "dead";
    return this.elapsed >= this.balance.modes.event.maxSeconds ? "core_cap" : null;
  }

  emit(type, fields = {}, seq = ++this.#seq) {
    this.#events.push({ stepTick: this.stepTick, seq, type, ...fields });
  }

  drainEvents() {
    const events = this.#events;
    this.#events = [];
    return events;
  }

  enqueue(cmd) {
    // Reserve adjacent event slots for commandResult and a possible choiceResolved.
    const seq = this.#seq + 1;
    this.#seq += 2;
    if (cmd?.type !== "choose" || typeof cmd.choice !== "string") return { accepted: false, seq };
    this.#commands.push({ seq, choice: cmd.choice, choiceId: cmd.choiceId });
    return { accepted: true, seq };
  }

  flushCommands() {
    for (const { seq, choice, choiceId } of this.#commands) {
      const applied = this.pendingChoice?.includes(choice) && applyUpgradeChoice(this, choice, this.balance);
      const status = applied ? "applied" : this.pendingChoice ? "invalid" : "stale";
      this.emit("commandResult", { atStep: this.stepTick, choiceId, status }, seq);
      if (applied) {
        this.pendingChoice = null;
        this.emit("choiceResolved", { choiceId, choice, auto: false }, seq + 1);
      }
    }
    this.#commands.length = 0;
  }

  step(mask, dt = 1 / this.balance.TICK_HZ) {
    if (this.finished || this.#endReason) return;
    this.flushCommands();
    this.input = decodeInput(mask);
    this.#tick++;
    this.advance(dt);
    const reason = this.internalReason();
    if (reason) {
      this.finished = true;
      this.#endReason = reason;
      this.emit("finished", { reason });
    }
  }

  finishExternally(reason) {
    if (!EXTERNAL_REASONS.includes(reason)) throw new Error(`Invalid external end reason: ${reason}`);
    if (this.#endReason) return;
    this.flushCommands();
    if (reason === "wallclock") this.finished = true;
    this.#endReason = reason;
    this.emit("finished", { reason });
  }

  view(limits) { return projectState(this, limits); }
  resultState() { return projectState(this, REMOTE_LIMITS); }
  result() {
    return {
      ...resultFromSnapshot(this.resultState(), this.elapsed, this.balance),
      end_reason: this.endReason,
      end_step_tick: this.stepTick,
      engineVersion: this.engineVersion,
      balanceHash: this.balanceHash,
    };
  }

  serialize() { return structuredClone(checkpoint(this, this.engineVersion + 1)); }
  canonical() {
    if (this.engineVersion === 3) return canonicalV3(this);
    return this.engineVersion === 1 ? canonicalV1(this) : canonicalV2(this);
  }
}
