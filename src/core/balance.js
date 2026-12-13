export function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const clearTimeSeconds = 15 * 60;

// The read-first release must keep emitting the exact S3 balance hash on v2.
export const S3_BALANCE = deepFreeze({
  // World
  WORLD_WIDTH: 3200,
  WORLD_HEIGHT: 3200,

  // Player
  PLAYER_BASE_HP: 5,
  PLAYER_MAX_HP_CAP: 10,
  PLAYER_BASE_SPEED: 240,
  PLAYER_SPEED_CAP: 320,
  PLAYER_SPEED_RAMP_SEC: 500,
  PLAYER_BASE_ATTACK: 12,

  // Attack upgrade progression (20 steps, total +138 => final attack 148)
  ATTACK_UPGRADE_MAX: 20,
  ATTACK_UPGRADE_AMOUNTS: [
    5, 4, 4, 4, 4, 4, 3, 3, 3, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 7,
  ],

  // Enemies
  ENEMY_BASE_SPEED_MIN: 50,
  ENEMY_BASE_SPEED_MAX: 105,
  ENEMY_SPEED_FACTOR_MAX: 1.5,
  ENEMY_SPEED_RAMP_SEC: 420,
  ENEMY_DIFFICULTY_TIME_SCALE: 75,

  INITIAL_SPAWN_DELAY_MS: 650,
  MIN_SPAWN_DELAY_MS: 380,
  MIN_SPAWN_DELAY_MS_STRONG: 280,
  MIN_SPAWN_DELAY_MS_LATE: 250,
  LATE_SPAWN_DELAY_START_SEC: 600,
  SPAWN_DELAY_DECREASE_PER_SECOND: 4,

  EXTRA_ENEMIES_CAP: 4,
  EXTRA_ENEMIES_CAP_STRONG: 6,

  // Legacy cap-ramp constants kept for compatibility with older systems.
  MAX_ACTIVE_ENEMIES_BASE: 300,
  MAX_ACTIVE_ENEMIES_LATE: 700,
  ENEMY_CAP_RAMP_START_SEC: 360,
  ENEMY_CAP_RAMP_END_SEC: 24 * 60,

  ENEMY_CULL_DISTANCE: 2600,
  ENEMY_SPAWN_MARGIN: 80,
  ENEMY_BASE_HP: 48,
  ENEMY_HP_PER_DIFFICULTY: 11,

  // Enemy catalog
  ENEMY_TYPES: {
    runner: { baseHp: 23, score: 10, speedMultiplier: 1.15, tier: "weak" },
    mite: { baseHp: 17, score: 10, speedMultiplier: 1.3, tier: "weak" },
    grunt: { baseHp: 37, score: 20, speedMultiplier: 1, tier: "mid" },
    soldier: { baseHp: 45, score: 20, speedMultiplier: 0.9, tier: "mid" },
    shooter: { baseHp: 39, score: 50, speedMultiplier: 0.85, tier: "mid" },
    brute: { baseHp: 67, score: 30, speedMultiplier: 0.8, tier: "strong" },
    titan: { baseHp: 89, score: 30, speedMultiplier: 0.6, tier: "strong" },
  },

  // Cells
  CELL_BASE_COUNT: 3,
  CELL_MAX_COUNT: 8,
  CELL_BASE_RADIUS: 60,
  CELL_BASE_ROTATION_SPEED: 1,
  CELL_ROTATION_SPEED_INCREASE_PER_SECOND: 1 / 40,

  // Fragment drops
  INITIAL_ITEM_KILL_THRESHOLD: 20,
  ITEM_SPAWN_MARGIN: 120,

  DAMAGE_INVINCIBLE_DURATION_MS: 1500,
  CLEAR_TIME_SEC: clearTimeSeconds,
  ENDLESS_START_SEC: clearTimeSeconds,
  DIFFICULTY_HORIZON_SEC: clearTimeSeconds,

  // 3-phase difficulty system
  PHASE2_START_SEC: 5 * 60,
  PHASE3_START_SEC: 10 * 60,

  PHASE_ENEMY_CAP_P1: 200,
  PHASE_ENEMY_CAP_P2: 400,
  PHASE_ENEMY_CAP_P3: 600,

  PHASE_SPAWN_DELAY_MAX: { 1: 620, 2: 470, 3: 340 },
  PHASE_SPAWN_DELAY_MIN: { 1: 320, 2: 220, 3: 160 },

  PHASE_SPAWN_AMOUNT_BONUS: { 1: 1, 2: 2, 3: 3 },

  PHASE_AGGRO_RADIUS_MULTIPLIER: { 1: 1.0, 2: 1.2, 3: 1.35 },
  PHASE_AGGRO_CHASE_SPEED_MULTIPLIER: { 1: 1.0, 2: 1.05, 3: 1.15 },

  SHOOTER_CAP_STEP_SEC: 150,
  SHOOTER_SPAWN_INTERVAL_SEC: 10,

  ENDLESS_CAP_STEP_SEC: 120,
  ENDLESS_CAP_STEP: 40,
  ENDLESS_CAP_MAX: 700,
  ENDLESS_CHASE_SPEED_MAX: 1.30,
  ENDLESS_SHOOTER_INTERVAL_SEC: 8,

  // Boss encounters
  BOSS_FIRST_SPAWN_KILLS: 100,
  BOSS_SPAWN_KILL_STEP_FIRST: 130,
  BOSS_SPAWN_KILL_STEP_INCREMENT: 15,
  BOSS_CONTACT_DAMAGE: 1,
  BOSS_PATTERN_DAMAGE: 1,
  BOSS_CELL_HIT_COOLDOWN_SEC: 0.09,
  BOSS_CLOSE_PATTERN_DISTANCE: 220,
  BOSS_CLOSE_PATTERN_COOLDOWN_MULTIPLIER: 0.5,
  BOSS_REPEL_RADIUS: 220,
  BOSS_REPEL_PUSH_SPEED: 240,
  BOSS_HP_FIRST: 450,
  BOSS_HP_EARLY_STEP: 400,
  BOSS_HP_EARLY_COUNT: 10,
  BOSS_HP_LATE_STEP: 600,
  BOSS_SCALING_GROUP_SIZE: 5,
  BOSS_DAMAGE_TAKEN_MULTIPLIER_STEP: 0.1,
  BOSS_DAMAGE_TAKEN_MULTIPLIER_MIN: 0.2,
  BOSS_PATTERN_COOLDOWN_MULTIPLIER_STEP: 0.1,
  BOSS_PATTERN_COOLDOWN_MULTIPLIER_MIN: 0.2,
  BOSS_REWARD_BASE: 600,
  BOSS_REWARD_PER_SPAWN: 500,
  BOSS_COIN_MIN: 18,
  BOSS_COIN_MAX: 42,
  BOSS_PACHINKO_TICKET_DROP_CHANCE: 0.5,
  BOSS_HEALTH_POTION_DROP_CHANCE: 0.5,
  HEALTH_POTION_HEAL_AMOUNT: 1,
  HEALTH_POTION_LIFETIME_SEC: 30,

  TICK_HZ: 20,
  clearScoreMultiplier: 1.5,
  difficulty: {
    cellAttackEquivalence: 2,
    timePressureWeight: 0.8,
    strengthPressureWeight: 0.2,
    endlessPressureCap: 0.08,
    endlessPressurePerMinute: 0.008,
    tierProgressKills: 600,
    weakTierDrop: 0.8,
    weakTierEnd: 0.2,
    midTierEnd: 0.5,
    strongTierEnd: 0.3,
  },
  enemies: {
    minHp: 10,
    fallbackScore: 10,
    hpScaleStart: 0.62,
    hpScaleEnd: 0.82,
    hpScaleIncrease: 0.2,
    aggroRadius: 260,
    aggroVariance: 40,
    roamJitter: 0.16,
    roamJitterOffset: 0.08,
    roamSpeedMultiplier: 0.55,
    endlessChaseRampMinutes: 10,
    separationRadius: 72,
    separationWeight: 0.9,
    knockbackSpeed: 140,
    knockbackSeconds: 0.12,
    // The current weak/mid/strong picker does not include shooters.
    typesByTier: {
      weak: ["runner", "mite"],
      mid: ["grunt", "soldier"],
      strong: ["brute", "titan"],
    },
  },
  shooter: {
    initialShotDelay: 1.4,
    nearDistance: 220,
    farDistance: 320,
    retreatMultiplier: 0.85,
    approachMultiplier: 1.1,
    tangentWeight: 0.65,
    projectileRadius: 5,
    projectileLifetime: 2.6,
    projectileSpeedStart: 220,
    projectileSpeedEnd: 500,
    endlessProjectileBonusCap: 40,
    endlessProjectileBonusPerMinute: 4,
    cooldownStart: 3,
    cooldownEnd: 2,
    minCooldown: 1.6,
    endlessCooldownBonusCap: 0.25,
    endlessCooldownBonusPerMinute: 0.015,
  },
  cells: {
    lockOnRadius: 280,
    homingSpeed: 320,
    returnSpeed: 440,
    returnSnapDistance: 24,
    returnPlayerSpeedMultiplier: 1.6,
    returnDistanceMultiplier: 8,
  },
  fragments: {
    killStepBase: 24,
    killsPerStepIncrease: 120,
    killStepIncrease: 6,
    minKillStep: 8,
  },
  damage: {
    varianceStart: 0.8,
    varianceRange: 0.4,
    contact: 1,
    projectile: 1,
    criticalChance: 0.2,
    criticalMultiplier: 2,
  },
  healthUpgradeAmount: 2,
  magnet: { radius: 80, pullSpeed: 450 },
  modes: {
    regular: {
      logicalWidth: 960,
      logicalHeight: 540,
      fallbackPlayerSpeed: 220,
      fallbackStrengthBaseCells: 2,
      enemyHpBonusMinutes: 5,
      enemyHpBonus: 3,
      fallbackEnemySpeed: 60,
      shooterEndlessSpawnStart: 20 * 60,
      shooterSeparationRadius: 96,
      shooterSeparationWeight: 1.2,
      shooterProjectileScale: 1.35,
      strongMagnetRadius: 300,
      strongMagnetPullSpeed: 600,
      cellPoolSize: 24,
      cellHitRadius: 3,
      cellKillStep: 50,
      chainAttackRadius: 220,
      chainAttackMaxHops: 2,
      maxActiveFragments: 3,
      coinLifetime: 30,
      ticketLifetime: 30,
      coinSpawnJitter: 4,
      pickups: {
        fragmentPixelScale: 0.55,
        fragmentFallbackScale: 1.4,
        ticketPixelScale: 0.48,
        ticketFallbackScale: 1.8,
        potionPixelScale: 0.42,
        potionFallbackScale: 2,
        coinPixelScale: 0.5,
        fragmentPixelRadius: 28,
        fragmentFallbackRadius: 4,
        coinPixelRadius: 42,
        coinFallbackRadius: 14,
        ticketPixelBody: { radius: 46, offsetX: 18, offsetY: 22 },
        potionPixelBody: { radius: 42, offsetX: 22, offsetY: 34 },
        ticketAndPotionFallbackRadius: 5,
        ticketSpeedMin: 160,
        ticketSpeedMax: 260,
        potionSpeedMin: 150,
        potionSpeedMax: 240,
        burstSeconds: 0.45,
      },
      attackUpgradeFallback: 3,
      boss: {
        types: {
          boss1: { scale: 1.1, speedMin: 52, speedMax: 66 },
          boss2: { scale: 1.06, speedMin: 45, speedMax: 58 },
          boss3: { scale: 1, speedMin: 50, speedMax: 62 },
        },
        patterns: [
          { id: "charge", cooldown: 5 },
          { id: "bomb", cooldown: 6 },
          { id: "needle", cooldown: 5.5 },
          { id: "center_blast", cooldown: 7 },
        ],
        initialPatternDelay: 2,
        fallbackCooldown: 5.5,
        fallbackSpeed: 52,
        worldMargin: 96,
        hazardWorldMargin: 80,
        fallbackScale: 2.4,
        spawnMargin: 180,
        pixelHitRadius: 34,
        fallbackHitRadius: 28,
        charge: { range: 720, speed: 520, windup: 0.8 },
        bomb: { countMin: 3, countMax: 5, distanceMin: 70, distanceMax: 230, radius: 78, fuse: 1.1, lock: 0.7 },
        needle: { directions: 16, windup: 0.7, radius: 8, scale: 2.2, speed: 260, lifetime: 3 },
        centerBlast: { radius: 350, windup: 3 },
        rewardCoinsPerSpawn: 4,
        ticketSpeedMin: 170,
        ticketSpeedMax: 270,
        coinDistanceMin: 8,
        coinDistanceMax: 42,
        coinSpeedMin: 140,
        coinSpeedMax: 300,
      },
      entityScales: { small: 0.45, medium: 0.55, large: 0.65, player: 0.5 },
      fallbackEnemyScales: { runner: 0.9, mite: 0.75, grunt: 0.95, soldier: 1, shooter: 1, brute: 1.08, titan: 1.2 },
      enemyHitRadii: { small: 12, medium: 14, large: 20 },
      playerHitRadius: 16,
      badgeSlots: { initial: 3, max: 8, unlockInterval: 5 * 60 },
      badges: {
        rarityWeights: { normal: 0.5, epic: 0.4, unique: 0.1 },
        skipScore: { normal: 500, epic: 1000, unique: 3000 },
        scoreMultiplier: 1.5,
        scorePlusMultiplier: 2,
        bloodHungryKills: 300,
        bloodHungryHeal: 2,
        regenInterval: 60,
        regenHeal: 2,
        extraDamageTaken: 1,
        cellBonus: 1,
        cellPlusBonus: 2,
        hpBonus: 2,
        hpPlusBonus: 4,
        fragmentBonus: 1,
        playerSpeedMultiplier: 1.5,
        enemySpawnMultiplier: 1.5,
        fragmentIntervalMultiplier: 0.7,
        smallPlayerScale: 0.85,
        tinyPlayerScale: 0.8,
        bossDamageMultiplier: 2,
        bossRewardMultiplier: 3,
      },
    },
    event: {
      maxSeconds: 60 * 60,
      maxTickSeconds: 0.25,
      spawnDistance: 820,
      spawnDistanceRange: 420,
      shooterEndlessProjectileStart: 1200,
      projectileHitRadius: 20,
      enemyHitRadius: 28,
      cellHitRadius: 22,
      coinPickupRadius: 28,
      fragmentPickupRadius: 36,
    },
  },
});

export const BALANCE = deepFreeze({
  ...S3_BALANCE,
  view: {
    width: S3_BALANCE.modes.regular.logicalWidth,
    height: S3_BALANCE.modes.regular.logicalHeight,
  },
});

export const {
  WORLD_WIDTH,
  WORLD_HEIGHT,
  PLAYER_BASE_HP,
  PLAYER_MAX_HP_CAP,
  PLAYER_BASE_SPEED,
  PLAYER_SPEED_CAP,
  PLAYER_SPEED_RAMP_SEC,
  PLAYER_BASE_ATTACK,
  ATTACK_UPGRADE_MAX,
  ATTACK_UPGRADE_AMOUNTS,
  ENEMY_BASE_SPEED_MIN,
  ENEMY_BASE_SPEED_MAX,
  ENEMY_SPEED_FACTOR_MAX,
  ENEMY_SPEED_RAMP_SEC,
  ENEMY_DIFFICULTY_TIME_SCALE,
  INITIAL_SPAWN_DELAY_MS,
  MIN_SPAWN_DELAY_MS,
  MIN_SPAWN_DELAY_MS_STRONG,
  MIN_SPAWN_DELAY_MS_LATE,
  LATE_SPAWN_DELAY_START_SEC,
  SPAWN_DELAY_DECREASE_PER_SECOND,
  EXTRA_ENEMIES_CAP,
  EXTRA_ENEMIES_CAP_STRONG,
  MAX_ACTIVE_ENEMIES_BASE,
  MAX_ACTIVE_ENEMIES_LATE,
  ENEMY_CAP_RAMP_START_SEC,
  ENEMY_CAP_RAMP_END_SEC,
  ENEMY_CULL_DISTANCE,
  ENEMY_SPAWN_MARGIN,
  ENEMY_BASE_HP,
  ENEMY_HP_PER_DIFFICULTY,
  ENEMY_TYPES,
  CELL_BASE_COUNT,
  CELL_MAX_COUNT,
  CELL_BASE_RADIUS,
  CELL_BASE_ROTATION_SPEED,
  CELL_ROTATION_SPEED_INCREASE_PER_SECOND,
  INITIAL_ITEM_KILL_THRESHOLD,
  ITEM_SPAWN_MARGIN,
  DAMAGE_INVINCIBLE_DURATION_MS,
  CLEAR_TIME_SEC,
  ENDLESS_START_SEC,
  DIFFICULTY_HORIZON_SEC,
  PHASE2_START_SEC,
  PHASE3_START_SEC,
  PHASE_ENEMY_CAP_P1,
  PHASE_ENEMY_CAP_P2,
  PHASE_ENEMY_CAP_P3,
  PHASE_SPAWN_DELAY_MAX,
  PHASE_SPAWN_DELAY_MIN,
  PHASE_SPAWN_AMOUNT_BONUS,
  PHASE_AGGRO_RADIUS_MULTIPLIER,
  PHASE_AGGRO_CHASE_SPEED_MULTIPLIER,
  SHOOTER_CAP_STEP_SEC,
  SHOOTER_SPAWN_INTERVAL_SEC,
  ENDLESS_CAP_STEP_SEC,
  ENDLESS_CAP_STEP,
  ENDLESS_CAP_MAX,
  ENDLESS_CHASE_SPEED_MAX,
  ENDLESS_SHOOTER_INTERVAL_SEC,
  BOSS_FIRST_SPAWN_KILLS,
  BOSS_SPAWN_KILL_STEP_FIRST,
  BOSS_SPAWN_KILL_STEP_INCREMENT,
  BOSS_CONTACT_DAMAGE,
  BOSS_PATTERN_DAMAGE,
  BOSS_CELL_HIT_COOLDOWN_SEC,
  BOSS_CLOSE_PATTERN_DISTANCE,
  BOSS_CLOSE_PATTERN_COOLDOWN_MULTIPLIER,
  BOSS_REPEL_RADIUS,
  BOSS_REPEL_PUSH_SPEED,
  BOSS_HP_FIRST,
  BOSS_HP_EARLY_STEP,
  BOSS_HP_EARLY_COUNT,
  BOSS_HP_LATE_STEP,
  BOSS_SCALING_GROUP_SIZE,
  BOSS_DAMAGE_TAKEN_MULTIPLIER_STEP,
  BOSS_DAMAGE_TAKEN_MULTIPLIER_MIN,
  BOSS_PATTERN_COOLDOWN_MULTIPLIER_STEP,
  BOSS_PATTERN_COOLDOWN_MULTIPLIER_MIN,
  BOSS_REWARD_BASE,
  BOSS_REWARD_PER_SPAWN,
  BOSS_COIN_MIN,
  BOSS_COIN_MAX,
  BOSS_PACHINKO_TICKET_DROP_CHANCE,
  BOSS_HEALTH_POTION_DROP_CHANCE,
  HEALTH_POTION_HEAL_AMOUNT,
  HEALTH_POTION_LIFETIME_SEC,
  TICK_HZ,
} = BALANCE;

// Encode objects in lexicographic key order, including integer-like keys.
// Array order and the standard JSON number spelling are significant.
function sortedJson(value) {
  if (Array.isArray(value)) return "[" + Array.from(value, (item) => sortedJson(item) ?? "null").join(",") + "]";
  if (value === null || typeof value !== "object") return JSON.stringify(value);

  const entries = [];
  for (const key of Object.keys(value).sort()) {
    const encoded = sortedJson(value[key]);
    if (encoded !== undefined) entries.push(JSON.stringify(key) + ":" + encoded);
  }
  return "{" + entries.join(",") + "}";
}

function hashBalance(balance) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(sortedJson(balance))) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

const DEFAULT_BALANCE_HASH = hashBalance(BALANCE);
const S3_BALANCE_HASH = hashBalance(S3_BALANCE);

export function balanceHash(balance = BALANCE) {
  if (balance === S3_BALANCE) return S3_BALANCE_HASH;
  return balance === BALANCE ? DEFAULT_BALANCE_HASH : hashBalance(balance);
}
