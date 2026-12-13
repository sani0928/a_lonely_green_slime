# 일반 게임·이벤트 게임 공통 엔진 설계

- 상태: 초안 (설계만, 코드 변경 없음)
- 기준 커밋: `7ce1fdf` (master, 체크포인트 v1 복원 머지 이후)
- 관련 문서: 랭킹 식별자 설계 문서(백엔드, 별도 PR에서 작성 중). 점수 제출 형식은 그 문서와 겹치므로 이 문서는 참조만 하고 결정은 [열린 질문](#7-열린-질문)으로 남긴다.

## 0. 요약

- 지금은 같은 게임 규칙이 두 벌 있다. 일반 게임은 `src/scenes/GameScene.js`와 `src/systems/*`(Phaser 객체·Arcade 물리 위에서 동작)에, 이벤트 게임은 `event-server/game-core.js`(`EventGameCore`)에 있다. `src/core/*`에 공유 함수가 일부 있지만 일반 게임은 그중 일부만 쓰고, 스폰·전투·보상·보스·뱃지는 아직 따로 구현돼 있다.
- 목표는 **Phaser와 무관하고 결정적인 시뮬레이션 코어 하나**(`src/core/sim/`)를 두는 것이다. 프런트(일반 게임)는 이 코어를 브라우저에서 고정 틱으로 돌리고, 이벤트 서버는 같은 코어를 서버에서 돌린다. 씬은 스냅샷을 그리고 코어 이벤트에 반응(소리·연출·HUD)하는 역할만 맡는다.
- 밸런스 수치는 `src/core/balance.js` 한 파일에 모은다. 이벤트 서버 Docker 이미지가 이미 `src/core/`를 복사하므로 빌드 설정을 바꿀 필요가 없다.
- `random.js`의 상태 넘침은 `state = (state + 0x6d2b79f5) | 0`으로 고친다. 상태가 2^53 미만이면 기존 출력과 비트 단위로 같다. 그래서 **체크포인트 버전은 올리지 않고** v1을 읽을 때 `randomState`만 정규화한다. 체크포인트 v2는 코어에 정수 틱 같은 새 필드가 생기는 단계에서 v1→v2 마이그레이션과 함께 도입한다.
- 구현은 PR 하나 크기의 단계 11개(S0~S10)로 나눈다. 모든 단계에서 “같은 시드 + 같은 입력 기록 → 같은 상태 해시”를 확인하는 골든 리플레이 테스트를 통과해야 한다.

---

## 1. 현재 구조 조사

### 1.1 파일 배치

| 영역 | 일반 게임 | 이벤트 게임 |
|---|---|---|
| 진입/루프 | `GameScene.update(time, delta)`: Phaser가 주는 가변 `delta`로 매 프레임 진행 | `event-server/server.js`: `setInterval(…, 50)`마다 `core.tick(0.05)` 호출(20Hz 고정 dt) |
| 규칙 본체 | `src/systems/*` 12개 파일(약 5,000줄), Phaser 스프라이트의 `getData/setData`에 상태 저장 | `event-server/game-core.js` `EventGameCore`(303줄), 평범한 객체 배열에 상태 저장 |
| 공유 함수 | `src/core/*` 중 `random`, `difficulty`, `movement.movementVector`, `cellRules`, `bossRules`, `runState`만 사용 | `src/core/*` 대부분 사용(`enemyRules.createEnemy/moveEnemies`, `collisionRules`, `upgradeRules` 등) |
| 렌더 | 같은 씬이 규칙과 렌더를 함께 처리 | `src/scenes/EventGameScene.js`가 `GameScene`을 상속하고 `serverControlled: true`로 로컬 물리·스폰을 멈춘 뒤 서버 스냅샷을 그림 |
| 상수 | `src/config/constants.js`(게임플레이 값과 렌더 값이 섞여 있음) + 각 system 파일의 지역 상수(예: `magnetSystem.js`의 `BASE_RADIUS = 80`) | `constants.js` 일부 + `game-core.js`·`enemyRules.js` 안의 하드코딩 숫자(820, 420, 28, 20, 36, 280, 320, 450 …) |
| 저장/복원 | 없음 | 체크포인트 v1: `serializeCheckpoint()` JSON → gzip(level 1) → Base64 → Redis(`EX 3900`) |

### 1.2 규칙별 비교

“같음”은 현재 코드상 공식이 같다는 뜻이다. 부동소수 연산 순서까지 같다는 뜻은 아니다.

| 규칙 | 일반 게임 (위치) | 이벤트 게임 (위치) | 차이 |
|---|---|---|---|
| **시간 진행** | `GameScene.update`: `elapsedTime += delta/1000`. 일시정지·업그레이드 선택 중에는 멈춤 | `tick`: `elapsed += 0.05`. **업그레이드 선택(`pendingChoice`) 중에도 계속 흐름.** 일시정지는 서버의 `game.paused` | 선택 중 시간 정지 여부가 다름. 일반은 가변 dt, 이벤트는 고정 dt |
| **종료 조건** | HP 0. 시간 상한 없음 | HP 0 또는 60분(`MAX_SECONDS`) | 이벤트에만 60분 상한이 있음 |
| **플레이어 이동** | `playerSystem.handleMovement`: `movementVector` + Arcade 속도. 속도는 `difficultySystem.updateDifficultyScaling`에서 계산하고 `runner` 뱃지 배수를 곱함 | `movement.moveWithinBounds`(`playerSpeedAt`) | 공식은 같음. 이벤트에는 뱃지 배수 없음. 일반은 물리 바디가 이동시킴(프레임 dt) |
| **월드 경계** | `physics.world.setBounds` | `moveWithinBounds`에서 clamp | 같은 결과를 다른 방식으로 얻음 |
| **적 스폰 주기** | Phaser `time.addEvent` 타이머, 매 프레임 `delay = profile.spawnDelaySeconds*1000`으로 갱신. 씬 시계 기준 | `spawnAccumulator`(게임 시간) 기반 `while` 루프 | 주기 공식(`difficultyProfileAt`)은 같음. 시계가 다름(Phaser 시간 vs 게임 시간) |
| **스폰 수** | `1 + round(extraCap*pressure) + PHASE_SPAWN_AMOUNT_BONUS`. `extraCap = 4 * 뱃지 스폰 배수` | `1 + round(4*pressure) + (1/2/3)` | 뱃지 배수를 빼면 같음 |
| **스폰 상한** | `maxActiveEnemiesAt * 뱃지 배수` | `maxActiveEnemiesAt` | 뱃지 배수 |
| **스폰 위치** | `enemySystem.getRandomSpawnPosition`: **카메라 화면 가장자리 + 80px**(화면 크기에 따라 달라짐) | 플레이어 주변 원형 820~1240px | **다름.** 일반은 해상도에 따라 결과가 달라져 결정적이지 않음 |
| **적 종류** | `pickSpawnType`: 티어 선택 + **슈터 상한·주기**(`SHOOTER_*`, `ENDLESS_SHOOTER_*`) | `createEnemy`: `TYPES_BY_TIER`에 슈터가 없음 | **이벤트에는 슈터가 생성되지 않음**(이동·사격 코드는 있으나 도달 불가) |
| **적 HP** | `initializeEnemyStats`: 기본 + 난이도 + **엔드리스 5분마다 +3** | `createEnemy`: 기본 + 난이도 | 엔드리스 HP 보너스가 이벤트에 없음 |
| **적 속도** | 스폰 시 `randomInt(min*speedFactor, max*speedFactor)`(정수, 그 시점 속도 계수를 고정) | 스폰 시 실수 랜덤(계수 없음), 매 틱 이동에서 `enemySpeedFactorAt` 곱함 | 계수 적용 시점과 정수화 여부가 다름 |
| **적 이동/분리** | `moveEnemiesTowardsPlayer`: 공간 격자(64px)로 이웃 탐색 | `enemyRules.moveEnemies`: 전체 쌍 O(n²) 분리 | 탐색 방식과 합산 순서가 다름. 이벤트는 적 600마리에서 비용이 큼 |
| **원거리 적 컬링** | `cullDistantEnemies`(2600px) | 없음 | 이벤트에 없음 |
| **충돌 판정** | Arcade `physics.add.overlap` 11쌍. 바디 반지름은 크기별 12/14/20px | `overlaps(a, b, r)` 거리 판정, 적 접촉 28px, 탄 20px 고정 | 판정 반경과 방식이 다름 |
| **피격/무적** | `playerSystem.applyPlayerDamage`(1.5초 무적, 일시정지 중 무적 정지) | `collisionRules.damagePlayer`(1.5초) | 공식은 같음. 일시정지 처리가 다름 |
| **셀 공격** | `cellSystem.updateCellProjectiles` + `upgradeSystem.onBulletHitEnemy`: 피해 0.8~1.2배, **크리티컬·체인 뱃지, 넉백 0.12초** | `updateCellProjectiles`: 피해 0.8~1.2배. 넉백 없음 | 뱃지와 넉백이 이벤트에 없음 |
| **셀 수** | 업그레이드 선택(`applyUpgrade` `cell_count`). `updateCellCountByKills`는 정의만 있고 호출되지 않음 | `upgradeRules.applyUpgradeChoice` | 같음. 일반 쪽 미사용 코드 정리 필요 |
| **점수** | 처치 시 코인 생성, **코인을 주울 때** `modifyKillScore`(뱃지 1.5배/2배) 적용 후 가산 | 처치 시 `applyEnemyDamage`가 더한 점수를 다시 빼고 코인 생성, 주울 때 가산 | 기본 흐름은 같음. 이벤트에는 뱃지 배수 없음. 이벤트는 더했다 빼는 우회 구조 |
| **코인** | 자석 80px/450px·s(강자석 뱃지), 수명(`updateCoinLifetime`), 생성 위치 ±4 랜덤 | 자석 80px/450px·s, 수명 없음, 위치 랜덤 없음 | 수명·뱃지·랜덤 지터 |
| **파편(업그레이드 아이템)** | 처치 임계 `24 + floor(k/120)*6` × 뱃지 배수, 활성 파편 상한, 실패 시 임계 이월 | 같은 기본식, 배수·상한 없음 | 뱃지 배수와 상한 |
| **업그레이드 선택지** | 셀/공격/HP + 뱃지 장착 UI + 파칭코 티켓 | 셀/공격/HP만 | 뱃지·파칭코 없음 |
| **보스** | `bossSystem.js`(945줄): 처치 수 기반 등장, 패턴·탄·드랍(파칭코 티켓, 포션) | 없음 | 이벤트에 없음 |
| **뱃지** | `badgeSystem.js`, 5분마다 슬롯 +1 | 없음(`badgeRules.js`는 있으나 코어가 쓰지 않음) | 이벤트에 없음 |
| **페이즈** | `difficulty.phaseAt`(5분/10분). 시각 효과는 씬 | 같은 함수 | 같음 |
| **난이도 압력** | `difficultySystem.getSpawnPressure` | `difficultyProfileAt` | 공식은 같음. 함수가 두 벌 |
| **클리어 보너스** | `endGame`: 15분 이상이면 ×1.5 | `resultFromSnapshot`: ×1.5 | 같음 |
| **난수** | `create()`에서 `authoritativeSeed`가 없으면 `Math.random`(현재 항상 이 경우). `compassSystem`은 `Math.random`을 직접 씀 | `createSeededRandom(seed)`, 체크포인트에 상태 저장 | 일반 게임은 재현할 수 없음 |

### 1.3 결론

1. 이벤트 코어는 일반 게임 규칙의 **부분집합이고 일부는 다르다**(슈터 없음, 스폰 위치, 넉백, 엔드리스 HP, 선택 중 시간 흐름). 오너가 의도한 차이인지 정리되지 않은 상태라 [D1](#d1-이벤트-모드의-규칙-범위)에서 결정한다.
2. 일반 게임은 화면 크기, Phaser 시계, `Math.random`, 물리 엔진에 의존하므로 같은 입력을 넣어도 같은 결과가 나오지 않는다.
3. 공유 함수(`src/core/*`)는 이미 있지만 “틱 하나를 진행하는 주체”가 두 개(Phaser 씬, `EventGameCore`)다. 이 주체를 하나로 합치는 것이 이 설계의 핵심이다.

---

## 2. 목표 구조

### 2.1 계층

```
┌──────────────────────────── 브라우저 ────────────────────────────┐
│ GameScene (Phaser)                                               │
│   └ 렌더: SnapshotRenderer ← sim.view()     연출: sim.drainEvents() │
│ InputAdapter (키보드/터치 → 입력 비트)                            │
│ SimDriver ─┬─ LocalSimDriver  : 브라우저에서 createSim 고정 틱 실행 │
│            └─ RemoteSimDriver : WebSocket으로 서버 스냅샷 수신     │
└──────────────────────────────────────────────────────────────────┘
┌──────────────────────────── 이벤트 서버 ─────────────────────────┐
│ server.js → createSim(같은 모듈) 20Hz → 스냅샷 전송·체크포인트     │
└──────────────────────────────────────────────────────────────────┘
          공통: src/core/sim/*  +  src/core/balance.js  (Phaser·DOM·Node API 없음)
```

### 2.2 코어 인터페이스(초안)

```js
// src/core/sim/index.js
export const ENGINE_VERSION = 1;            // 규칙 코드가 바뀌면 올림(결과·체크포인트에 기록)

export function createSim({ seed, mode = "regular", balance = BALANCE, restored = null }) → Sim

interface Sim {
  // 1틱 진행. input은 비트마스크(UP=1, DOWN=2, LEFT=4, RIGHT=8). dt 인자는 받지 않음.
  step(inputMask: number): void;
  // 틱 사이에 적용하는 명령. 적용 틱을 기록해 리플레이 가능하게 함.
  command(cmd: { type: "choose", choice } | { type: "equipBadge", id, slot } | { type: "pachinko" } …): boolean;

  readonly tick: number;                    // 정수. elapsed = tick * TICK_SECONDS
  view(): SimView;                          // 렌더용 읽기 전용 스냅샷(현재 snapshot()과 같은 역할)
  drainEvents(): SimEvent[];                // 이번 틱 이후 쌓인 사건 목록
  result(): { score, play_seconds, is_clear, engine_version, balance_hash };
  serialize(): object;                      // 체크포인트용 순수 JSON
}

type SimEvent =
  | { type: "enemyKilled", id, x, y, enemyType }   | { type: "playerHit", source: "contact"|"projectile", isShooter }
  | { type: "coinPicked", value }                   | { type: "itemPicked", choices }
  | { type: "phaseChanged", phase }                 | { type: "clearReached" }
  | { type: "bossSpawned", id }                     | { type: "badgeSlotUnlocked", count }
  | { type: "finished", isClear };
```

**틱과 시간.** `TICK_HZ`는 `balance.js`에 둔다(초기값 20, 현재 서버와 같음. [D2](#d2-틱-레이트) 참고). 경과 시간은 정수 `tick`에서 계산하고 실수를 누적하지 않는다. 일시정지와 업그레이드 선택 중 정지는 코어 규칙(`pendingChoice`가 있으면 시간 정지 여부)과 드라이버(일시정지 중에는 `step`을 호출하지 않음)로 나눈다.

**입력.** 코어는 틱마다 비트마스크 하나만 받는다. 입력 기록은 `[[tick, mask], …]` 형태로 값이 바뀔 때만 남기는 런렝스 방식이다. 명령은 `[[tick, cmd], …]`로 남긴다. 이 둘과 시드, `ENGINE_VERSION`, `balance_hash`가 있으면 한 판을 완전히 재현할 수 있다.

**난수.** 코어 안의 모든 난수는 `createSeededRandom` 스트림 하나에서 뽑는다. `Math.random`, `Date`, `performance`, `Phaser.Math.Between`은 코어에서 금지한다(린트 규칙 또는 테스트로 검사, S3 참고). 일반 게임의 시드는 판마다 브라우저에서 만든다(`crypto.getRandomValues`). 서버가 시드를 발급할지는 랭킹 문서와 엮인 [열린 질문](#7-열린-질문)이다. 연출용 난수(파티클, 흔들림, 나침반 후보 선택)는 씬에서 `Math.random`을 그대로 써도 된다. 단 그 결과가 게임 상태에 영향을 주면 안 된다.

**결정성 규칙(코어 코드 작성 규약).**
1. 상태는 평범한 객체와 배열만 쓴다. 엔티티는 `id`로 참조하고 객체 참조(`targetRef`)는 쓰지 않는다. 직렬화하면 객체 참조가 끊기기 때문이다.
2. 순회 순서는 배열 순서(생성 순)로 고정한다. 공간 격자도 셀 키 순서가 아니라 원래 배열 순서로 결과를 합산한다.
3. 틱 안에서는 실행 순서를 고정한다: 입력 → 시간 → 난이도 → 스폰 → 적 이동 → 보스 → 투사체 → 셀 → 충돌·피해 → 보상 → 종료 판정 → 이벤트 기록.
4. 같은 JS 엔진 안에서는 위 규칙만 지키면 결정적이다. 엔진이 다르면(V8 vs JavaScriptCore) `Math.sin/cos/exp/hypot` 결과의 마지막 비트가 다를 수 있다. 이 차이는 브라우저 결과를 서버에서 검증할 때만 문제가 된다([D3](#d3-일반-게임-점수-검증-방식)).

### 2.3 프런트와 이벤트 서버가 같은 코어를 쓰는 방식

| | 일반 게임 | 이벤트 게임 |
|---|---|---|
| 코어 실행 위치 | 브라우저(`LocalSimDriver`) | 이벤트 서버(`server.js`) |
| 틱 공급 | `update(time, delta)`에서 누산기: `acc += delta; while (acc >= TICK_MS) { sim.step(input); acc -= TICK_MS }`. 한 프레임 최대 틱 수에 상한을 둠(탭 복귀 시 폭주 방지) | `setInterval(50ms)` 그대로 유지 |
| 렌더 | 직전·현재 `view()`를 `acc/TICK_MS` 비율로 보간 | 수신 스냅샷 보간(지금 `EventGameScene`이 하는 방식) |
| 렌더 코드 | **같은 `SnapshotRenderer`**(`EventGameScene`의 스프라이트 동기화 코드를 `src/render/`로 추출) | 같음 |
| 연출 | `drainEvents()` → 사운드·팝업·HUD 갱신 | 서버가 스냅샷과 함께 이벤트를 보냄(또는 스냅샷 차이로 추론, S5에서 결정) |
| 모드 차이 | `mode: "regular"` | `mode: "event"`. 차이(60분 상한 등)는 코드 분기가 아니라 `balance.modes.event` 데이터로 표현 |

`event-server/game-core.js`의 `EventGameCore`는 S3에서 `createSim`을 감싸는 얇은 어댑터가 된다. 기존 `server.js`, 체크포인트 형식, 테스트는 그대로 동작한다. 이후 단계에서 어댑터를 없앨지는 선택 사항이다.

### 2.4 밸런스 수치의 위치

- **파일:** `src/core/balance.js` 하나. 모든 값을 `Object.freeze`한 객체로 export한다(JSON이 아니라 JS 모듈로 둔다. 이유는 [D5](#d5-밸런스-파일-형식)).
- **범위:** 게임 결과에 영향을 주는 모든 숫자. `constants.js`의 게임플레이 값, `game-core.js`와 `enemyRules.js`의 하드코딩 숫자, system 파일의 지역 상수(자석 반경, 넉백 140px·s와 0.12초, 체인 홉 수, 크리티컬 확률 0.2 …), 판정 반경, `TICK_HZ`, 모드별 차이(`modes.regular`, `modes.event`).
- **남는 것:** 렌더·연출 값(그리드 색, 트윈 시간, 폰트, `USE_PIXEL_SPRITES`, `DEV_MODE`)은 `src/config/constants.js`에 남긴다. 옮기는 동안 `constants.js`가 `balance.js`의 값을 같은 이름으로 다시 export해서 기존 import가 깨지지 않게 한다.
- **버전:** `balanceHash()`(안정 정렬한 JSON의 해시)를 결과와 체크포인트에 기록한다. 같은 엔진 버전이라도 수치가 바뀌면 리플레이가 달라지기 때문이다.
- **배포:** `src/core/` 아래에 두므로 이벤트 서버 `Dockerfile`(`COPY src/core/`)과 `railway.toml`의 `watchPatterns`(`/src/core/**`)를 바꾸지 않아도 된다. `src/core/` 밖에 두면 두 파일을 함께 고쳐야 한다.

---

## 3. GameScene.js 분리 경계

이후 “GameScene 역할 분리” 작업은 이 표를 따른다. 기준: **게임 결과(점수, 생존, 클리어, 다음 틱 상태)에 영향을 주면 코어**, Phaser 객체를 만지면 씬, 둘 다 아니면 별도 시스템이다.

### 3.1 코어로 갈 것 (`src/core/sim/*`)

| 현재 위치 | 내용 |
|---|---|
| `GameScene.update` | 경과 시간 증가, 클리어 도달 판정(`isClearAchieved`), 5분마다 뱃지 슬롯 +1 |
| `GameScene.endGame` | 최종 점수 계산(클리어 ×1.5) |
| `GameScene.create` | 초기 상태(점수, HP, 공격력, 셀, 파편 임계, 뱃지 슬롯). `createRunState` 확장 |
| `difficultySystem.*` | 난이도 계수, 속도 램프, 압력, 스폰 주기. **Phaser 타이머(`spawnEvent`)를 코어 누산기로 대체** |
| `enemySystem` | 스폰(수, 위치, 종류, 스탯), 슈터 상한, 이동·분리(공간 격자), 컬링, 슈터 사격, 탄 만료, 적-탄 상호작용 |
| `playerSystem.handleMovement`, `applyPlayerDamage` | 이동, 피해, 무적 |
| `cellSystem` | 셀 각도, 목표 선택, 유도·복귀, 셀 수 |
| `upgradeSystem` | 피격 처리(피해 편차, 크리티컬, 체인, 넉백), 코인 생성·수명·획득 점수, 파편 생성·임계, 업그레이드 적용, 포션, 파칭코 **결과 추첨** |
| `magnetSystem` | 코인 끌어당김 |
| `badgeSystem` | 뱃지 효과(점수 배수, 속도, 재생, 스폰 배수, 강자석 …)와 장착 규칙 |
| `bossSystem` | 등장 조건, HP·보상, 이동, 패턴 타이밍·탄, 접촉, 드랍. **Phaser `time.delayedCall`·트윈 기반 타이밍을 틱 타이머로 대체** |
| `collisionSystem` | Arcade `overlap` 11쌍을 반경 판정으로 대체. 반경은 `balance.js` 값 |

### 3.2 씬에 남을 것 (`GameScene` / `EventGameScene`)

- Phaser 생명주기(`preload`, `create`, `update`, `shutdown`), 리사이즈, 카메라 추적.
- `SnapshotRenderer` 호출: 스프라이트 생성·풀링·제거, 방향 프레임, 보간.
- 배경 그리드와 페이즈 시각 효과(`updateVisualPhase`, `drawBackgroundGrid`, `getMajorGridWaveState`).
- `drainEvents()`에 따른 연출: `showPhaseAlert`, 클리어 문구, 점수 팝업·트윈, 피격 플래시, 파티클, 효과음.
- HUD 갱신(`hudSystem`), 나침반(`compassSystem`, 표시만 함), 개발용 디버그 오버레이.
- 오버레이 UI(업그레이드·뱃지·파칭코 선택, 일시정지, 게임 오버)의 표시. 사용자가 고른 결과는 `sim.command()`로 넘긴다.

### 3.3 별도 시스템으로 뺄 것

| 새 모듈(제안 경로) | 내용 | 이유 |
|---|---|---|
| `src/engine/simDriver.js` (`LocalSimDriver`, `RemoteSimDriver`) | 고정 틱 누산기, 일시정지, 보간 비율, 프레임당 최대 틱 수 | 씬과 코어 사이 시간 관리. 가짜 시계로 단위 테스트 가능 |
| `src/engine/inputAdapter.js` | 키보드·WASD·터치 → 입력 비트마스크, 입력 기록 | 일반/이벤트 공용. 리플레이 기록의 원천 |
| `src/render/snapshotRenderer.js` | 현재 `EventGameScene`의 `serverEnemySprites` 등 동기화 코드 | 일반/이벤트가 같은 렌더러를 쓰게 함 |
| `src/systems/playLogSystem.js` | `playLogStats`, 분당 스냅샷, `submitPlayLog` | 지금은 `GameScene.create` 안의 클로저. 코어 이벤트(`playerHit`)를 구독하는 방식으로 바꿈 |
| `src/api/scoreApi.js`(기존) 연결부 | 결과 제출 | 제출 형식은 랭킹 문서에서 결정 |
| `bgmSystem`, `soundGuard`(기존) | 그대로 | 이미 분리됨 |

---

## 4. 난수 정수 넘침과 체크포인트 v1 호환

### 4.1 문제

`src/core/random.js`:

```js
state += 0x6d2b79f5;          // |0 이 없어 state가 계속 커지는 실수가 됨
let value = state;
value = Math.imul(value ^ (value >>> 15), value | 1);
```

- 호출마다 `state`가 약 1.83×10⁹씩 커진다. 약 **490만 번** 호출하면 2^53을 넘고, 그 뒤로는 더해도 아랫자리 비트가 반올림으로 사라진다.
- 이벤트 코어는 어그로가 없는 적 하나당 틱마다 난수를 2번 쓴다(`moveEnemies`의 배회각). 적 200마리면 틱당 약 400번, 20Hz 기준 **10분 남짓**이면 2^53에 도달한다. 60분 판이면 약 2^57까지 올라가서 `state mod 2^32`의 아래 4~5비트가 항상 0이 된다. 그만큼 난수 품질(주기와 분포)이 떨어진다.
- 계산은 IEEE 754 배정밀도라서 **결정성은 유지된다**. JSON 직렬화도 실수를 정확히 왕복시키므로 지금의 체크포인트 복원도 정상 동작한다. 즉 정확성보다는 품질 문제이고, Mulberry32의 전제(32비트 상태)가 깨진 것이다.

### 4.2 처리 방법

```js
state = (state + 0x6d2b79f5) | 0;   // 표준 Mulberry32
// 복원 시
if (Number.isFinite(savedState)) state = savedState | 0;
```

**같은 출력이 보장되는 이유:** 이후 연산(`^`, `>>>`, `|`, `Math.imul`)은 모두 피연산자를 ToInt32/ToUint32로, 즉 mod 2^32로 바꾼다. 따라서 `state`가 2^53 미만으로 정확히 표현되는 동안에는 `state`와 `state | 0`이 같은 출력을 만든다. 시드 해시 초기값(`2166136261`, uint32 범위)도 마찬가지다.

**검증(S0 완료 조건):** 수정 전 구현을 테스트 파일에 복사해 두고 확인한다.
1. 시드 여러 개에 대해 처음 100만 번의 출력이 일치한다.
2. 2^53 미만의 임의 저장 상태(예: 2^40, 2^52 근처)에서 복원했을 때 이후 출력이 일치한다.
3. 2^53을 넘는 저장 상태도 오류 없이 복원되고 `getState()`가 int32 범위를 반환한다.

### 4.3 체크포인트 v1 호환

| 항목 | 결정(추천) |
|---|---|
| 버전 올림 | **S0에서는 올리지 않는다.** `CHECKPOINT_VERSION = 1` 유지 |
| 읽기 | v1의 `randomState`를 `| 0`으로 정규화한다. 기존 검증(`Number.isFinite`)은 그대로 둔다 |
| 쓰기 | 새 코드는 항상 int32 `randomState`를 쓴다. 롤백한 옛 코드도 이 값을 그대로 읽을 수 있으므로 **롤백이 안전하다** |
| 2^53 이상이던 진행 중 판 | 정규화 뒤 첫 난수부터 “서버가 재시작하지 않았다면 나왔을 값”과 달라질 수 있다. 배포 자체가 서버 재시작이고, 이벤트 판은 서버가 권위를 가지며 입력 리플레이 검증을 하지 않으므로 **허용한다**. 판의 연속성(점수, 위치, 적)은 유지된다 |
| 마이그레이션 수명 | Redis 체크포인트 TTL이 3,900초이므로 배포 후 약 65분이 지나면 v1은 남지 않는다. 그래도 v1 읽기 코드는 v2가 도입된 다음 릴리스까지 유지하고 그 뒤에 삭제한다 |

**v2는 언제 도입하나:** S3에서 코어에 정수 `tick`, `engineVersion`, `balanceHash`가 들어갈 때 올린다.
- 쓰기는 v2, 읽기는 v1과 v2를 모두 받는다.
- `migrateV1ToV2(state)`: `tick = Math.round(elapsed / TICK_SECONDS)`, `engineVersion = 1`, `balanceHash = "v1-legacy"`, `randomState | 0`.
- 단 v2 쓰기를 배포한 뒤 v1만 읽는 코드로 롤백하면 진행 중 판을 복원하지 못한다(`Unsupported event checkpoint version`으로 아카이브됨). 그래서 S3은 **이벤트 진행 시간 밖에 배포**하거나, “v2를 읽을 수 있는 코드”를 먼저 배포하고 다음 PR에서 쓰기를 v2로 바꾸는 2단계 배포를 한다(추천: 2단계, S3 안에서 플래그로 처리).

---

## 5. 단계별 구현 계획

### 5.0 모든 단계의 공통 규칙

- **게임이 항상 동작한다.** 각 단계가 끝나면 일반 게임과 이벤트 게임을 둘 다 플레이할 수 있어야 한다. 큰 전환(S6, S9)은 URL 플래그 `?engine=core`로 감싼다.
- **동일성 테스트(골든 리플레이).** S1에서 만드는 하네스를 쓴다.
  - 픽스처: `tests/core/golden/*.json` = `{ seed, mode, ticks, inputs: [[tick, mask]], commands: [[tick, cmd]], expected: { hashes: { "600": "…", "6000": "…" }, result } }`
  - 해시: `serialize()`를 키 정렬된 JSON으로 만든 뒤 sha256(`node:crypto`)
  - 실행: `npm test`(루트, `tests/**/*.test.js`), 이벤트 서버 쪽은 `event-server/*.test.js`(Docker 이미지 안에서 실행되므로 `src/core/`만 import한다)
  - 재기록: `node scripts/record-golden.mjs`. **골든 해시가 바뀌는 PR은 설명에 “규칙 변경: 골든 재기록”과 이유를 적는다.** 해시가 바뀌면 안 되는 단계(리팩터링)에서 바뀌면 실패로 본다.
- **체크포인트 왕복.** N틱 진행 → 직렬화 → 복원 → M틱 진행한 결과가 N+M틱을 한 번에 진행한 결과와 같은 해시인지 확인한다(지금 있는 150틱 테스트를 하네스로 일반화).
- **규칙이 바뀌는 단계(S4, S7, S8)는 이벤트 진행 시간 밖에 배포**한다([D4](#d4-규칙-변경-배포-시점)).

### S0. 난수 넘침 수정

- **범위:** `random.js`의 `|0`, 복원 시 정규화. 체크포인트 버전은 유지.
- **파일:** `src/core/random.js`, `event-server/shared-core.test.js`(또는 새 `tests/core/random.test.js`).
- **하지 않을 것:** 다른 규칙 변경, 버전 올림.
- **완료 조건:** [4.2](#42-처리-방법)의 검증 3개 통과. 기존 `event-server` 테스트 전부 통과. CI 3개 잡 초록.
- **동일성:** 구현 비교 테스트(구현 2개, 같은 출력).

### S1. 결정성 하네스와 이벤트 코어 기준값

- **범위:** 골든 리플레이 하네스, 안정 해시, 기록 스크립트, 현재 `EventGameCore` 기준 골든 3개(짧은 판 600틱, 업그레이드 선택 포함 6,000틱, 체크포인트 왕복). 운영 코드는 바꾸지 않는다.
- **파일:** `tests/core/replayHarness.js`(새), `tests/core/golden/*.json`(새), `tests/core/golden.test.js`(새), `scripts/record-golden.mjs`(새). `EventGameCore`에 `inputMask` 변환이 필요하면 테스트 쪽 헬퍼로 처리한다.
- **완료 조건:** `npm test`에서 골든 테스트 통과. 같은 픽스처를 두 번 실행해도 해시가 같다. 의도적으로 `balance` 값 하나를 바꾸면 테스트가 실패하는지 수동으로 확인하고 PR 설명에 적는다.
- **동일성:** 이 단계가 기준선이다.

### S2. 밸런스 수치를 한 파일로

- **범위:** `src/core/balance.js` 생성. `constants.js`의 게임플레이 값과 `game-core.js`·`enemyRules.js`·`movement.js`·`cellRules.js`·`collisionRules.js`·`magnetSystem.js`의 하드코딩 숫자를 옮긴다. `constants.js`는 같은 이름으로 다시 export한다. `balanceHash()` 추가.
- **파일:** `src/core/balance.js`(새), `src/config/constants.js`, `src/core/*.js`, `event-server/game-core.js`, `src/systems/magnetSystem.js`.
- **하지 않을 것:** 값 변경. 렌더 상수 이동.
- **완료 조건:** 골든 해시가 바뀌지 않는다. `vite build`와 `test:assets` 통과. 이벤트 서버 Docker 이미지 테스트 통과(파일이 `src/core/` 아래에 있으므로 Dockerfile 변경 없음).
- **동일성:** S1 골든 그대로.

### S3. 코어 시뮬레이션 모듈 추출

- **범위:** `EventGameCore`의 로직을 `src/core/sim/`로 옮겨 `createSim` 인터페이스([2.2](#22-코어-인터페이스초안))로 만든다. 정수 `tick` 필드, 입력 비트마스크, `command`, `drainEvents`, `view`를 추가한다. `EventGameCore`는 어댑터로 남긴다. 체크포인트 v2 읽기(v1→v2 마이그레이션)를 추가하고, v2 쓰기는 환경변수 `EVENT_CHECKPOINT_WRITE_V2`로 켠다(기본 꺼짐, 다음 배포에서 켬). 코어 디렉터리에서 `Math.random`·`Date`·`performance`·`Phaser`를 쓰지 않는지 검사하는 테스트를 추가한다.
- **주의:** 경과 시간은 이 단계에서도 **기존처럼 실수를 누적**한다(`elapsed += 0.05`). 정수 틱에서 계산하도록 바꾸면 부동소수 하위 비트가 달라져 골든이 깨지므로 S4로 미룬다.
- **파일:** `src/core/sim/index.js`, `src/core/sim/step.js`, `src/core/sim/checkpoint.js`(새), `event-server/game-core.js`, `event-server/server.js`(버전 처리만), 테스트.
- **완료 조건:** 골든 해시가 바뀌지 않는다. v1 체크포인트 픽스처(실제 형식, gzip+Base64 봉투 포함)를 v2 코드가 복원한다. v2 쓰기를 켠 상태에서 체크포인트 왕복 테스트 통과. `server.test.js` 통과.
- **동일성:** S1 골든 + 체크포인트 v1 픽스처.

### S4. 이벤트 코어 규칙을 일반 게임 규칙에 맞춤 (보스·뱃지 제외)

크기가 커서 두 PR로 나눈다. 둘 다 **의도적으로 골든을 재기록**한다.

- **S4a 생성·이동:** 슈터 생성(상한·주기), 엔드리스 HP 보너스, 스폰 시 속도 계수 처리, 공간 격자 분리(합산 순서는 배열 순서), 컬링, 스폰 위치(**고정 논리 화면 크기** `balance.spawn.viewHalfWidth/Height`를 기준으로 한 가장자리 + 마진. [D6](#d6-일반-게임-체감-변화-허용-범위)), 경과 시간을 `tick * TICK_SECONDS`로 계산.
- **S4b 전투·보상·선택:** 넉백, 판정 반경을 크기별 값으로, 코인 수명과 ±4 지터, 파편 상한과 실패 시 이월, 업그레이드 선택 중 시간 정지 규칙([D1](#d1-이벤트-모드의-규칙-범위) 결과에 따름), 점수 “더했다 빼기” 제거(점수는 코인 획득 시에만 증가).
- **파일:** `src/core/sim/*`, `src/core/enemyRules.js`, `src/core/balance.js`, 골든 픽스처.
- **완료 조건:** 새 골든 통과. 일반 게임 규칙과 맞춘 항목마다 단위 테스트 1개 이상(예: “슈터 상한을 넘지 않는다”, “넉백 0.12초 동안 추적하지 않는다”). 600마리 기준 1틱 처리 시간이 S3 대비 늘지 않는다(간단한 벤치 테스트, 경고만). 이벤트 판 수동 플레이 확인.
- **동일성:** 재기록한 골든. PR 설명에 바뀐 규칙 목록을 적는다.

### S5. 스냅샷 렌더러 추출

- **범위:** `EventGameScene`의 스냅샷→스프라이트 동기화 코드를 `src/render/snapshotRenderer.js`로 옮긴다. 이벤트 화면은 그대로 동작해야 한다. 서버가 스냅샷과 함께 `events`를 보낼지 결정해서 반영한다(추천: 보낸다. 사운드 타이밍이 정확해진다).
- **파일:** `src/render/snapshotRenderer.js`(새), `src/scenes/EventGameScene.js`, `event-server/server.js`(events 필드 추가 시), `tests/frontend/snapshotRenderer.test.js`(새, `tests/frontend/fakes.js` 활용).
- **완료 조건:** 가짜 Phaser 객체로 “스냅샷 A → B 적용 시 스프라이트 생성·이동·제거”를 검증하는 테스트 통과. 이벤트 판 수동 플레이에서 화면 차이 없음.
- **동일성:** 골든 영향 없음(코어 미변경).

### S6. 일반 게임을 코어로 구동 (플래그, 기본 꺼짐)

- **범위:** `LocalSimDriver`, `inputAdapter`, `playLogSystem`을 추가한다. `?engine=core`일 때 `GameScene`이 Phaser 물리·스폰 타이머·system 규칙 호출을 끄고 코어와 `SnapshotRenderer`로 동작한다. 코어 이벤트에 사운드·HUD·연출을 연결한다. 보스·뱃지는 아직 코어에 없으므로 플래그 모드에서는 빠진다(PR 설명에 적는다).
- **파일:** `src/engine/simDriver.js`, `src/engine/inputAdapter.js`, `src/systems/playLogSystem.js`(새), `src/scenes/GameScene.js`, `tests/frontend/simDriver.test.js`(새).
- **완료 조건:** 가짜 시계 테스트: 같은 `delta` 수열 → 같은 틱 수, 같은 입력 기록 → Node에서 직접 돌린 결과와 같은 해시. 플래그 없이 기존 게임이 그대로 동작(`test:assets` 포함). 플래그를 켜고 15분 클리어까지 수동 플레이.
- **동일성:** 브라우저 드라이버 결과 = Node 골든.

### S7. 뱃지를 코어로

- **범위:** 뱃지 효과·장착 규칙·슬롯 해금을 코어로 옮기고 `command({ type: "equipBadge" })`를 추가한다. 플래그 모드의 뱃지 UI를 명령으로 연결한다. 이벤트 모드 사용 여부는 `balance.modes.event.badges`로 정한다([D1](#d1-이벤트-모드의-규칙-범위)).
- **파일:** `src/core/sim/badges.js`(새), `src/core/badgeRules.js`, `src/systems/badgeSystem.js`(표시 부분만 남김), 오버레이 연결부.
- **완료 조건:** 뱃지별 단위 테스트, 뱃지 장착 골든 1개 추가, 플래그 모드 수동 확인.

### S8. 보스를 코어로 (두 PR)

- **S8a:** 등장 조건, HP·보상(`bossRules`), 이동, 접촉 피해, 처치 보상.
- **S8b:** 패턴·보스 탄·쿨다운 배수, 드랍(파칭코 티켓, 포션), 파칭코 결과 추첨(`command({ type: "pachinko" })`). Phaser `delayedCall`·트윈 기반 타이밍은 틱 타이머로 바꾼다.
- **파일:** `src/core/sim/boss.js`(새), `src/systems/bossSystem.js`(렌더·연출만 남김), `src/core/bossRules.js`.
- **완료 조건:** 보스 등장 골든(처치 수를 빨리 채우는 시나리오), 패턴별 단위 테스트, 플래그 모드에서 보스 3마리 이상 수동 확인.

### S9. 기본값 전환

- **범위:** 일반 게임의 기본 엔진을 코어로 바꾼다. 이전 경로는 `?engine=legacy`로 한 릴리스 동안 남긴다. 결과에 `engine_version`·`balance_hash`·시드를 포함한다(제출 형식은 랭킹 문서 결정을 따름).
- **완료 조건:** 오너 플레이 테스트 통과([D6](#d6-일반-게임-체감-변화-허용-범위)). 저사양 기기에서 프레임 확인(적 600마리, 60fps 목표, 최소 30fps).

### S10. 구 규칙 코드 삭제

- **범위:** `src/systems/*`의 규칙 코드, 미사용 함수(`updateCellCountByKills` 등), `?engine=legacy`, `constants.js`의 재export, v1 체크포인트 읽기(v2 도입 후 한 릴리스가 지났다면)를 삭제한다. `GameScene`은 [3.2](#32-씬에-남을-것-gamescene--eventgamescene) 범위만 남긴다.
- **완료 조건:** 골든 해시가 바뀌지 않는다. `GameScene.js`에서 `physics.add.overlap`, `time.addEvent`(스폰), 게임 상태를 바꾸는 `setData` 호출이 없다.

### 단계 의존 관계

```
S0 ─ S1 ─ S2 ─ S3 ─ S4a ─ S4b ─┬─ S6 ─ S7 ─ S8a ─ S8b ─ S9 ─ S10
                               └─ S5 ──┘
```

S5는 S4와 병렬로 진행할 수 있다. S6은 S5가 끝나야 시작한다.

---

## 6. 위험과 오너가 정해야 할 선택지

### 6.1 위험

| 위험 | 영향 | 대응 |
|---|---|---|
| 일반 게임 체감 변화(물리 엔진 → 반경 판정, 가변 프레임 → 고정 틱, 화면 크기 기반 스폰 → 고정 논리 화면) | 손맛이 달라짐 | 플래그 단계(S6~S8)에서 비교 플레이, 반경·마진은 `balance.js`에서 조정 |
| 20Hz 틱에서 빠른 탄이 판정을 건너뜀 | 슈터 탄 최대 약 540px/s면 틱당 27px 이동. 판정 반경(20px)보다 커서 빠져나갈 수 있음 | 탄은 선분-원 판정(이전 위치→현재 위치)으로 처리. S4b 완료 조건에 포함 |
| 브라우저 메인 스레드 부하 | 코어와 렌더가 같은 스레드에서 돎. 적 600마리 | 공간 격자(S4a), 프레임당 최대 틱 수 상한. 필요하면 나중에 Web Worker로 이동(인터페이스가 직렬화 가능하므로 가능) |
| 이벤트 서버 비용 | 지금 분리 연산이 O(n²) | S4a의 격자로 개선. 벤치 테스트로 회귀 감시 |
| 보스 이식 난이도 | 945줄, Phaser 시간·트윈에 강하게 묶여 있음 | S8을 두 PR로 나누고 패턴별 단위 테스트 |
| 이식 중 규칙이 세 벌이 됨 | 레거시 / 코어(플래그) / 이벤트가 잠시 공존 | S6~S9를 짧게 유지. 레거시에는 버그 수정만 하고 밸런스 변경은 `balance.js`에만 함 |
| 배포 중 체크포인트 비호환 | 진행 중 이벤트 판 복원 실패 → 아카이브 | v2 읽기 먼저, 쓰기 나중(2단계 배포), 규칙 변경 배포는 이벤트 시간 밖 |
| JS 엔진 간 부동소수 차이 | 브라우저 결과를 서버에서 재현하려 할 때만 문제 | [D3](#d3-일반-게임-점수-검증-방식)에서 검증을 하지 않기로 하면 영향 없음 |
| 이벤트 서버 이미지에 없는 파일 import | 코어가 `src/core/` 밖(예: `src/config/` 다른 파일)을 import하면 서버 부팅 실패 | 코어는 `src/core/`와 `src/config/constants.js`만 import한다는 규칙 + CI Docker 테스트(이미 있음) |

### 6.2 선택지

#### D1. 이벤트 모드의 규칙 범위
- (A) **추천:** 일반 게임과 같은 규칙(보스·뱃지·파칭코·슈터 포함). 모드 차이는 `balance.modes.event` 데이터(60분 상한, 일시정지 1회 등)로만 둔다. 업그레이드 선택 중에는 시간이 멈추되 이벤트 모드에만 선택 제한 시간(예: 15초, 초과 시 자동 선택)을 둔다. 서버에서 시간을 무한히 멈추는 악용을 막기 위해서다.
- (B) 이벤트는 단순화한 부분집합(보스·뱃지 없음)을 유지하고 차이를 데이터 플래그로 명시한다.
- 현재 차이(슈터 미생성 등)가 의도인지 실수인지도 함께 확인이 필요하다.

#### D2. 틱 레이트
- (A) **추천:** 20Hz(현재 서버와 같음) + 렌더 보간 + 탄 선분 판정. 서버 비용이 가장 낮고 기존 이벤트 동작과 이어진다.
- (B) 30Hz 또는 60Hz. 판정은 정확해지지만 서버 CPU가 1.5~3배로 늘고 이벤트 밸런스가 바뀐다.

#### D3. 일반 게임 점수 검증 방식
- (A) **추천(당분간):** 일반 게임 결과는 지금처럼 클라이언트를 신뢰한다. 다만 시드·입력 기록·`engine_version`을 결과와 함께 남길 수 있게 해 둔다.
- (B) 서버에서 입력 리플레이로 검증한다. 엔진 간 부동소수 차이 때문에 결정적 수학(삼각함수 테이블, 고정소수점)이 필요하고 작업량이 크다.
- 랭킹 문서의 결정에 따른다([열린 질문](#7-열린-질문) Q1).

#### D4. 규칙 변경 배포 시점
- (A) **추천:** 골든을 재기록하는 PR(S4, S7, S8)은 이벤트가 진행 중이지 않을 때만 배포한다. 체크포인트의 `engineVersion`이 현재와 다르면 그대로 이어서 진행하고 로그만 남긴다.
- (B) 서버가 옛 엔진 버전을 함께 보관하고 판마다 버전을 고정한다. 정확하지만 운영 부담이 크다.

#### D5. 밸런스 파일 형식
- (A) **추천:** JS 모듈(`src/core/balance.js`, `Object.freeze`). Node와 Vite 모두 import 속성 없이 읽을 수 있고, 주석을 달 수 있으며, Dockerfile 변경이 필요 없다.
- (B) JSON. 비개발자가 편집하기 쉽고 외부 도구와 연동하기 좋다. 대신 Node에서 `import … with { type: "json" }`가 필요하고 주석을 달 수 없다.

#### D6. 일반 게임 체감 변화 허용 범위
- 고정 논리 화면 기반 스폰(화면이 넓은 사용자가 지금보다 적을 가까이에서 보게 될 수 있음)과 반경 판정을 허용할지 정해야 한다.
- **추천:** 허용한다. 논리 화면 크기는 현재 기본 해상도 기준값으로 시작하고, S6 플래그 단계의 플레이 테스트 결과로 조정한다. S9 전환에는 오너의 플레이 승인을 조건으로 둔다.

---

## 7. 열린 질문

랭킹 식별자 설계 문서(백엔드)와 겹치는 부분이다. 결정은 각 문서에서 따로 하고, 여기서는 질문만 적는다.

- **Q1. 점수 제출 형식:** 일반 게임 결과에 `seed`, `engine_version`, `balance_hash`, 입력 기록(또는 그 해시)을 포함할 것인가? 포함한다면 필수인가 선택인가? → D3과 연결.
- **Q2. 시드 발급 주체:** 일반 게임의 시드를 서버가 판 시작 시 발급할 것인가(랭킹 판 식별자와 묶임), 브라우저가 만들 것인가?
- **Q3. 판 식별자:** 지금 플레이 로그는 `run_id`(`getNextRunId`)를, 이벤트는 서버 `run_id`(UUID)를 쓴다. 랭킹 식별자와 이 두 값의 관계를 어떻게 둘 것인가? 코어는 식별자를 알 필요가 없도록 설계했다(드라이버/API 계층에서 붙임).
- **Q4. 엔진·밸런스 버전이 다른 기록의 랭킹 처리:** 같은 보드에 섞을 것인가, 시즌을 나눌 것인가?
- **Q5. 이벤트 결과 페이로드:** 현재 `{ run_id, score, play_seconds, is_clear, state, pause_used }`에 `engine_version`·`balance_hash`를 추가하면 Django 쪽 스키마 변경이 필요하다. 추가 시점(S3 또는 S9)은?
