# 랭킹 사용자 식별자 전환과 기록 검증 설계

상태: 초안 4차 (설계만, 코드 변경 없음. 1·2·최종 교차 리뷰 반영)
대상: 일반 게임 랭킹(`backend/scores`), 플레이 로그(`backend/playlogs`), 이벤트 랭킹(`backend/events`, `event-server`)
관련 문서: `docs/playlogs.md`, `docs/event_operations.md`, `docs/design/common_engine.md`(다른 작업에서 작성 예정)

## 0. 요약

- 지금 일반 랭킹은 **닉네임 문자열이 곧 사용자**다. 누구나 아무 닉네임으로 아무 점수나 `POST /api/scores/`에 보낼 수 있고, 서버는 그 값을 형식 변환만 하고 저장한다.
- 이벤트 랭킹은 이미 **Django `User`(Google 계정에 1:1로 연결)가 사용자**이고, 점수는 **event-server가 입력만 받아 직접 계산**한다.
- 추천안:
  1. 일반 랭킹에 **서버가 발급하는 익명 플레이어(`Player`)** 를 도입한다. 자격 증명은 서명 토큰이 아니라 **DB에서 해시를 대조하는 불투명(opaque) 비밀값**이며, 기기별로 따로 발급·폐기한다. 브라우저에는 `Secure; HttpOnly` 쿠키로 두고, CSRF 토큰은 API가 JSON으로 건네준다(프론트와 API의 출처가 달라 쿠키에서 읽을 수 없음, 2.4).
  2. 닉네임은 `Player.display_name`(표시용)으로만 쓰고, 항상 **고정 공개 태그**(`#7Q3K`)와 함께 보여 준다.
  3. 1단계 검증은 **소유·중복·형식·이상치 확인**이다. 서버 발급 run을 한 트랜잭션에서 한 번만 소비하고, 시간·점수 상한·플레이 로그 정합성을 검사한다. 이것은 "실제로 플레이했다"는 증명이 아니다. 실제 플레이 검증(입력 재생)은 공통 엔진 설계에 달려 있어 열린 질문으로 남긴다.
  4. 기존 닉네임 기록은 닉네임별 "레거시 플레이어"로 옮기되 **누구에게도 자동으로 넘겨주지 않는다**. 레거시 기록은 출처를 구분해 표시한다.
  5. 쓰기가 재개된 뒤의 운영 롤백은 **코드·플래그 전환**으로 한다. 물리적 역마이그레이션은 신규 쓰기 전에만 허용한다.
  6. Google 연결은 기본 전환(PR 1~8) 범위 밖의 선택 기능이며, PR 10a 착수 전에 확정할 열린 결정(6.3)으로 분리했다.

---

## 1. 현재 구조 조사

### 1.1 일반 게임 점수 제출 경로

1. 메인 메뉴에서 닉네임 오버레이(`src/ui/nicknameOverlay.js`)가 닉네임을 받는다.
   - `localStorage["A_lonely_green_slime_nickname"]`에 저장한다.
   - 빈 값이면 `""`로 시작한다(서버가 `PlayerN` 자동 이름을 붙인다).
   - 클라이언트 검증: 2자 이상, 한글 포함 시 20자 이하, 그 외 32자 이하.
2. 게임 시간: `GameScene.update`는 일시정지(`isPaused`)와 업그레이드 선택(`isChoosingUpgrade`) 중에는 `elapsedTime`을 늘리지 않는다(`src/scenes/GameScene.js` 700~718행). 15분(`CLEAR_TIME_SEC`)에 도달하면 클리어로 표시하고 엔드리스(`ENDLESS_START_SEC`)로 계속 진행한다.
3. 게임 종료 시 `GameScene.endGame()`이
   - 클리어면 `finalScore = Math.round(baseScore * 1.5)`로 계산하고,
   - `submitPlayLog(...)`를 **기다리지 않고(fire-and-forget) 오류를 삼키며** 보낸다. `play_seconds`는 소수 둘째 자리로 반올림한다.
   - `window.showGameOverOverlay(score, isClear, baseScore, playSeconds)`를 호출한다.
4. `showGameOverOverlay`(`src/ui/overlayUi.js`)는 먼저 랭킹을 새로고침하고(`await refreshLeaderboard()`), 그 뒤 `submitScore(nickname, score, playSeconds)`(`src/api/scoreApi.js`)를 **별도 요청으로** 보낸다. 그래서 같은 판의 플레이 로그와 점수는 순서가 보장되지 않고, 둘 중 하나만 저장될 수 있다. 응답의 `status`(`created`/`updated`/`kept`)로 메시지만 고른다.
5. 요청: `POST /api/scores/` JSON `{nickname, score, play_seconds?}`. 쿠키·CSRF·인증 헤더 없이 보낸다(이벤트 API와 다름).
6. 재시작 버튼은 `MainScene`을 바로 다시 시작한다(`src/ui/overlayUi.js` 778~781행). 메뉴를 거치지 않는 시작 경로가 있다.

### 1.2 일반 게임 백엔드 (`backend/scores`)

모델(`backend/scores/models.py`):

| 모델 | 필드 | 용도 |
|---|---|---|
| `Score` | `nickname`(32), `score`(정수), `created_at`, `last_played_at` | 닉네임당 전체 최고점 1행이 **의도**지만 **DB 유니크 제약은 없다**. 코드에서 `filter(...).first()`로만 처리하므로 동시 요청이나 과거 데이터로 같은 닉네임 행이 여러 개 있을 수 있다. `ScoreAttempt`(0003)보다 먼저 생긴 테이블이다. 0003이 당시 `Score` 행마다 시도 1개를 시드했으므로(`seed_score_attempts`) 시도가 없는 최고점이 지금 있는지는 운영 데이터에서 확인해야 한다 |
| `ScoreAttempt` | `nickname`(32, index), `score`(정수, index), `play_seconds`(nullable), `played_at` | 매 판 1행. 기간 랭킹의 원천 |

`score_list` 뷰(`backend/scores/views.py`):

- `POST`
  - 닉네임은 양끝 공백을 지운다(`strip`).
  - `score`는 `max(0, int(...))`. 변환에 실패하면 **0으로 저장**한다. 상한 없음.
  - `play_seconds`는 `max(0.0, float(...))`. 변환에 실패하면 **null로 저장**한다. 점수와의 정합성 검사 없음.
  - 닉네임이 `""` 또는 `"Player"`면 `_generate_auto_player_nickname()`이 `Score` 전체에서 `^Player(\d+)$`를 훑어 `Player{max+1}`을 만든다. 락이 없어 동시 요청 시 같은 번호가 나올 수 있다. (`Score`는 GET에는 쓰이지 않지만 이 자동 이름 검색에는 쓰인다.)
  - 그 외 닉네임은 길이만 검사한다(`_validate_nickname`). 대소문자·제어 문자·유니코드 정규화 검사 없음.
  - `ScoreAttempt`를 만들고, `Score`는 닉네임 기준으로 생성/갱신/유지(`created`/`updated`/`kept`)한다. 조회·생성·갱신이 별도 쿼리라 원자적이지 않다.
- `GET ?period=7d|30d|1y&limit=N`
  - 서버 기본값은 `30d`, `limit=10`, 최대 100. 알 수 없는 `period`는 30일로 처리한다.
  - `ScoreAttempt`에서 기간 내 기록을 `-score, -played_at` 순서로 훑으며 **닉네임별 첫 행**만 남긴다(`_get_period_leaderboard`). 같은 점수면 **최근 기록이 앞선다**.
  - `limit<=0`이면 루프가 첫 결과를 추가한 뒤에야 검사하므로 결과가 있으면 1건을 돌려준다(의도인지 불명확).
  - 응답 `[{nickname, score, play_seconds}]`.
- 레이트 리밋·스로틀 설정 없음(`REST_FRAMEWORK` 설정 없음). DRF 기본 인증 클래스에 `SessionAuthentication`이 들어 있지만 일반 브라우저 호출은 쿠키를 보내지 않으므로 지금은 CSRF 검사가 적용되지 않는다.
- 테스트 파일 없음(`backend/scores/tests.py` 없음).
- DB: 기본은 SQLite이고, `DATABASE_URL`이 있으면 PostgreSQL을 쓴다(`backend/config/settings.py` 85~93행). 운영은 Railway PostgreSQL. Railway는 새 프로세스를 띄우기 전에 `python manage.py migrate --noinput`을 실행한다(`backend/railway.toml` `preDeployCommand`). 즉 **마이그레이션이 끝난 뒤에도 잠시 구버전 코드가 새 스키마에서 요청을 처리한다**.

### 1.3 플레이 로그 (`backend/playlogs`)

- 클라이언트가 `localStorage["als_anonymous_id"]`에 `anon_<uuid>`를 만들어 보관하고(`getOrCreateAnonymousId`), 판마다 `run_<uuid>`를 만든다. `crypto.randomUUID`가 없으면 시간+`Math.random` 문자열로 대체하고, 저장소 접근이 실패하면 매번 새 ID를 만든다. 예전 `anon_<숫자>` 형식은 새 값으로 교체한다.
- `POST /api/playlogs/`가 `(anonymous_id, run_id)` 유니크로 `update_or_create` 한다. 소유권 검사가 없어 **같은 `run_id`로 `anonymous_id`만 바꾸면 행이 여러 개** 생기고, 이미 저장된 로그도 나중 요청으로 **덮어쓸 수 있다**.
- 스냅샷은 60초마다 하나씩 생기므로 60초 미만 판에는 스냅샷이 없다.
- **점수 제출과 플레이 로그가 연결되어 있지 않다.** `submitScore`는 `anonymous_id`·`run_id`를 보내지 않는다.

### 1.4 이벤트 게임 경로

1. Google OAuth(PKCE + nonce) 로그인(`backend/accounts/views.py`). 첫 로그인은 세션에 `google_pending_claims`만 남기고, 이벤트 닉네임 가입(`POST /auth/signup/`)을 끝내야 Django `User`와 `GoogleAccount`를 만들고 로그인 세션을 발급한다.
   - 식별자 매핑: `GoogleAccount.google_sub`(Google 계정 ID, 유니크) ↔ `GoogleAccount.user`(1:1) ↔ `User.id`. 이벤트 런·랭킹·상품은 모두 **`User.id`(FK)** 를 쓴다. `User.username`은 `google_<sub 해시>`.
   - `event_nickname`은 DB 유니크(대소문자 구분)이고, 가입 시 대소문자 무시 중복 검사를 한다. 변경 불가.
2. 동의(`EventConsent`) 후 `POST /api/events/entry/`가 `EventRun`(UUID, `seed`)을 만든다. 같은 사용자의 유효한 `ACTIVE` 런이 이미 있으면 새 런 대신 그 런의 새 입장 티켓을 준다. `POST /api/events/resume/`은 소유자를 확인한 뒤 재접속 티켓을 준다.
3. 티켓은 Redis의 60초 일회용 키다(`events/services.py: make_ticket`). 새 입장이면 초기 런 상태(`event:run:<id>`)도 `NX`로 함께 보관한다. event-server는 `GETDEL`로 티켓을 소비한다(`event-server/server.js` 72~75행).
4. 브라우저는 WebSocket에 티켓만 보낸 뒤 **방향키 입력·선택·일시정지·재개 메시지만** 보낸다. 시간·이동·스폰·피해·점수는 `event-server/game-core.js`(`EventGameCore`, `src/core/*` 공유 규칙)가 서버에서 계산한다.
5. 종료 시 event-server는 결과를 큐에 넣고(`finishGame`), `result-store.js`가 **POST 전에 Redis에 pending을 기록**한 뒤 `EVENT_INTERNAL_SECRET` HMAC으로 서명해 `POST /api/events/internal/finalize/`로 보낸다. 실패하면 자동 재시도하고, 재시작 후에도 pending에서 복구한다. 최종 실패한 결과는 운영자가 `replay-result.js`로 재전송한다(`docs/event_operations.md`).
6. Django는 서명을 검증하고 행 잠금(`select_for_update`) + 트랜잭션 안에서 `ACTIVE` 런만 `FINISHED`로 바꾸고 상품을 갱신한다. 이미 `FINISHED`인 런의 재전송에는 저장된 점수를 돌려준다(멱등).
7. 랭킹: `GET /api/events/leaderboard/`가 `FINISHED` 런만 대상으로 `user_id`별 최고점(`high_score`)과 합계(`aggregate`) 두 가지를 계산해 각각 상위 20명을 돌려준다. 표시는 `google_account.event_nickname`.

정리하면 이벤트는 "입력 재생 검증"이 아니라 **실시간 권위 서버 시뮬레이션**이다. 서버가 처음부터 직접 돌리므로 클라이언트 점수를 믿을 필요가 없다. 대신 판마다 서버 CPU와 WebSocket 연결이 필요하다.

### 1.5 닉네임 처리 비교

| 항목 | 일반 랭킹 | 이벤트 랭킹 |
|---|---|---|
| 사용자 키 | 닉네임 문자열 | `User.id` (`GoogleAccount.google_sub`와 1:1) |
| 닉네임 유일성 | 없음(같은 닉네임 = 같은 사람으로 합쳐짐) | `event_nickname` 유니크 |
| 닉네임 변경 | 매 판 자유 | 불가 |
| 자동 이름 | `PlayerN` (경쟁 조건 있음) | 없음 |
| 점수 출처 | 클라이언트 값 | event-server 계산 |

### 1.6 현재 문제 목록

1. **충돌**: 서로 다른 두 사람이 같은 닉네임을 쓰면 기록이 하나로 합쳐진다.
2. **사칭**: 남의 닉네임으로 높은 가짜 점수를 보내 그 사람의 기록을 덮을 수 있다.
3. **중복**: 한 사람이 닉네임을 바꿔 가며 여러 줄을 차지할 수 있다.
4. **점수 위조**: `curl` 한 줄로 임의 점수를 넣을 수 있다.
5. **원자성 없음**: `PlayerN` 번호와 `Score` 최고점 갱신이 동시 요청에서 꼬일 수 있다.
6. **판 단위 연결 없음**: 점수와 플레이 로그를 짝지을 수 없고, 로그는 덮어쓸 수 있다.

---

## 2. 사용자 식별자 방식

### 2.1 후보

| 후보 | 설명 | 장점 | 단점 |
|---|---|---|---|
| A. 클라이언트 생성 익명 ID (지금 `anonymous_id`) | 브라우저가 UUID를 만들어 보냄 | 구현이 거의 없음 | 서버가 발급하지 않아 아무 문자열이나 보낼 수 있음. 증명력 없음 |
| B. 서버 발급 익명 플레이어 + 불투명 자격 증명 | 첫 방문 시 서버가 `Player`와 기기별 비밀값을 발급. 서버는 해시만 저장하고 요청마다 대조 | 가입 마찰 없음. 비밀값 없이 남의 Player에 쓸 수 없음. 닉네임과 분리 | 저장소 삭제·기기 변경 시 기록을 잃음. 다계정은 막지 못함 |
| C. 계정 로그인 필수 (Google) | 이벤트처럼 로그인 후에만 랭킹 등록 | 사람 단위 식별이 가장 강함 | 가입 마찰로 참여율 감소 우려. 개인정보 범위 확대 |
| D. B + 선택적 계정 연결 | 기본은 B, 원하면 Google 계정에 연결 | 마찰 없이 시작, 원하는 사람만 복구·기기 간 이동 | 구현량 증가. 연결 권한 계약 필요(6.3) |
| E. 기기 지문 | 브라우저 특성으로 ID 추정 | 저장소 삭제에도 유지 | 부정확, 개인정보·정책 문제. **채택하지 않음** |

### 2.2 추천안: D (B를 먼저, 계정 연결은 후속)

- 식별 단위는 `Player`다. 랭킹 집계·중복 제거·최고점은 모두 `player_id`로 한다.
- 닉네임은 표시 전용이고 유일성을 강제하지 않는다. 대신 모든 랭킹 행에 **항상** 고정 공개 태그를 붙인다(`민트슬라임 #7Q3K`). 같은 이름이 같은 페이지에 있을 때만 붙이면 다른 기간·페이지에서 구분이 사라지므로 조건부 표시는 쓰지 않는다.
- 표시 이름 규칙: NFKC 정규화 → 제어 문자(Cc/Cf, 양방향 제어 문자 포함), 한글 채움 문자(U+115F·U+1160·U+3164·U+FFA0), 점자 공백(U+2800) 제거 → 연속 공백 1칸으로 축약 → 양끝 공백 제거 → 길이 검사(한글 포함 2~20, 그 외 2~32). 정규화 결과에 공백과 결합 부호를 제외한 글자·숫자·문장 부호·기호가 2자 이상 있어야 한다. 시각적으로 비슷한 문자(confusables)는 정규화로 막을 수 없으므로 태그 상시 표시와 신고·관리자 조치로 대응한다. 이름 필드를 생략하거나 빈 문자열·공백만 보내 발급하면 기본 표시 이름은 `Player`이고 화면에는 태그가 붙어 `Player #7Q3K`로 보인다.

### 2.3 데이터 모델 (제안)

새 앱 `backend/players`:

```text
Player
  id                UUID PK
  public_tag        char(4~6), unique, 발급 후 변경 불가 (충돌 시 재생성 재시도, 최대 N회)
  display_name      char(32)          # 기본값 "Player". 태그는 따로 표시하므로 이름에 넣지 않음
  display_name_norm text, index       # NFKC+casefold 결과. 32자 이름이 casefold 후 96자까지 늘어날 수 있어 길이 제한 없는 text
  user              FK(User, null)    # PR 10a에서 추가하는 칼럼 (6.3). PR 2의 players.0001에는 없음
  is_legacy         bool
  legacy_nickname   char(32, null)    # 부분 유니크: UniqueConstraint(fields=["legacy_nickname"], condition=Q(is_legacy=True))
  legacy_batch      char(32, null)    # 레거시를 만든 백필 식별자
  legacy_modified   bool default False # 관리자 수정·이전·ban 등 백필 이후 사람이 바꾼 레거시 Player 표시(역함수 제외용)
  is_banned         bool
  created_at, last_seen_at

PlayerCredential                      # 기기(브라우저)별 자격 증명
  id                UUID PK
  player            FK(Player)
  secret_hash       char(64), unique  # SHA-256(고엔트로피 비밀값). 원문은 저장하지 않음
  created_at, last_used_at
  expires_at                          # 슬라이딩 만료: 마지막 사용 후 180일
  revoked_at        null
  revoke_reason     char(32) blank

PlayerNameChange                      # 표시 이름 변경 이력 (신고 대응)
  player, old_name, new_name, changed_at

ScoreRun                              # 서버가 게임 시작 시 발급하는 "판"
  id                UUID PK
  player            FK(Player)
  credential        FK(PlayerCredential)
  issued_at         datetime
  expires_at        datetime
  status            issued | accepted | flagged | rejected
  decided_at        datetime null
  reason_code       char(32) blank    # flagged/rejected 사유 코드 (3.2 표)
  evidence          JSON blank        # 판정에 쓴 계산값·임계값. 180일 뒤 비움(D13)
  request_digest    char(64) blank    # 제출 본문 정규화 해시(멱등 재요청 판별)
  receipt_status    smallint null     # 최초 결정 응답의 HTTP 상태
  receipt_body      JSON null         # 최초 결정 응답 본문(created/updated/kept 포함)
  client_version    char(32)
  seed              char(64) blank    # 재생 검증 단계용(7장)

ScoreAttempt (기존 테이블에 칼럼 추가, 모두 null 허용)
  player            FK(Player, null)
  run               OneToOne(ScoreRun, null)   # DB에서 run당 시도 1개 보장
  status            char null: accepted | flagged   # null = 레거시(구 코드 또는 호환 경로)
  nickname          (기존) 제출 당시 표시 이름 스냅샷

Score (기존 테이블에 칼럼 추가)
  player            FK(Player, null)
  # 부분 유니크: UniqueConstraint(fields=["player"], condition=Q(player__isnull=False))

PlayLog (기존 테이블에 칼럼 추가)
  player            FK(Player, null)
  score_run         OneToOne(ScoreRun, null)   # DB 칼럼 score_run_id. 기존 문자열 run_id와 이름이 겹치지 않게 함
```

**레거시 판별 규칙.** Django 4.2에는 DB 기본값(`db_default`)이 없어, 마이그레이션 직후 잠시 도는 구 프로세스가 넣는 행은 새 칼럼이 모두 NULL이다. 그래서 별도 `source` 칼럼을 두지 않고 **`run IS NULL`을 레거시의 정의**로 쓴다. 새 경로는 반드시 `run`을 채우므로 이 정의는 구 프로세스·호환 경로·기존 데이터를 모두 덮는다.

- 레거시 행: `run IS NULL`. `status`는 NULL이거나(구 프로세스) 호환 경로가 쓴 `accepted`. 둘 다 "공개" 취급.
- 새 경로 행: `run IS NOT NULL`. `status`는 `accepted`/`flagged`.
- 백필 대상: `run IS NULL AND player IS NULL`.

**상태 원천.** 판정 상태의 원천은 `ScoreRun.status`다. `ScoreAttempt.status`는 같은 트랜잭션에서 함께 쓰는 사본이다. `rejected`는 `ScoreAttempt`를 만들지 않는다(3.2 표).

**PlayLog 키 격리.** 기존 `anonymous_id`·`run_id`는 NOT NULL이고 `(anonymous_id, run_id)` 복합 유니크가 있다.

- 새 경로 로그는 `anonymous_id = "player:<player_id>"`, `run_id = "srun:<score_run_id>"`로 채운다. run마다 값이 달라 복합 유니크와 충돌하지 않는다.
- 구 `POST /api/playlogs/`는 `player:`·`srun:` 접두어로 시작하는 값을 400으로 거부하고, 조회·갱신을 `score_run__isnull=True`인 행으로 한정한다(`PlayLog.objects.filter(score_run__isnull=True).update_or_create(...)`). 그래서 구 API가 같은 문자열 키로 새 경로 행을 바꿀 수 없다.

### 2.4 자격 증명 전달과 수명

D3의 추천은 **쿠키 + 명시적 CSRF 토큰 전달**이다.

**호스트 구도.** 프론트는 `https://a-lonely-green-slime.com`, API는 `https://api.a-lonely-green-slime.com`이다(`index.html`의 `GAME_API_BASE_URL`). 같은 사이트(same-site)라 `SameSite=Lax` 쿠키는 전송되지만 **출처(origin)가 달라** API가 내린 host-only `csrftoken` 쿠키를 프론트의 `document.cookie`로 읽을 수 없다. 공유 `CSRF_COOKIE_DOMAIN` 설정도 없다. 따라서 이벤트 API의 "쿠키에서 CSRF 토큰 읽기" 방식(`src/api/eventApi.js`)을 그대로 따라 할 수 없다. (이벤트 쪽이 운영에서 어떻게 동작하는지는 이 문서 범위 밖이며 별도 확인 대상이다.)

**CSRF 초기화.**

1. 프론트는 최초 상태 변경 요청 전에 `GET /api/players/csrf/`(`credentials: "include"`)를 호출한다. 서버는 `ensure_csrf_cookie`로 API 호스트에 `csrftoken` 쿠키를 내리고, 본문 `{"csrf_token": get_token(request)}`(Django 마스킹 토큰)를 돌려준다. CORS는 `CORS_ALLOWED_ORIGINS`의 운영 프론트 출처만 허용(`CORS_ALLOW_CREDENTIALS=True`는 이미 설정됨).
2. 프론트는 토큰을 메모리에만 들고 모든 비안전 요청에 `X-CSRFToken` 헤더로 보낸다. 403 `csrf_failed`를 받으면 토큰을 한 번 다시 받아 재시도한다.
3. 서버 검사 지점과 범위: 커스텀 인증 클래스는 CSRF를 자동 적용하지 않으므로, **Player 권한(쿠키)을 쓰는 상태 변경 엔드포인트**에 `csrf_protect`를 명시한다. 대상은 `POST /api/players/`(자격 증명이 없어도), `PATCH /api/players/me/`, `DELETE /api/players/me/credential`, `POST /api/scores/runs/`, `POST /api/scores/runs/<run_id>/submit/`이다. Django는 HTTPS에서 `Origin`을 `CSRF_TRUSTED_ORIGINS`와 대조하고, 헤더 토큰을 API 호스트의 `csrftoken` 쿠키와 대조한다.
   - **새 경로는 별도 URL이다.** 인증 제출은 `POST /api/scores/runs/<run_id>/submit/`로 하고, 기존 `POST /api/scores/`는 **레거시 전용**으로 남긴다. 레거시 엔드포인트는 인증 클래스를 붙이지 않아(`authentication_classes=[]`) `als_player` 쿠키를 읽지도 쓰지도 않고, 항상 `run=null`, `player=null` 레거시 행만 만든다. Player 권한을 전혀 쓰지 않으므로 CSRF 대상이 아니며, 지금처럼 CSRF 헤더 없는 구 번들 요청을 받는다.
   - **fallback 금지.** 새 경로 엔드포인트에서 자격 증명 실패(401)나 CSRF 실패(403 `csrf_failed`)가 나면 그대로 거절하고, 레거시 쓰기로 내려보내지 않는다. 레거시 엔드포인트도 요청에 쿠키나 `run_id`가 있다고 새 경로로 보내지 않는다.
   - CSRF 실패는 API 범위에서 JSON 403 `{"code": "csrf_failed"}`로 응답한다(`CSRF_FAILURE_VIEW` 또는 API 전용 처리).
   - PR 5 클라이언트는 이름 변경과 run 발급 요청 본문에 확인한 Player의 `expected_player_id`를 보내고 CSRF 재시도에도 같은 값을 유지한다. 서버는 쿠키로 인증한 뒤 이 값이 주어진 경우에만 대조한다. 불일치하면 이름·이력·변경 한도와 run을 그대로 두고 409 `player_changed`를 반환한다. 메뉴는 새 프로필을 보여 주고 다시 확인받는다. 이 필드를 생략한 기존 클라이언트도 쿠키 인증과 CSRF 검사를 거친다.
4. 대안: API를 프론트와 같은 출처(예: Vercel rewrite로 `/api/*` 프록시)에 두면 쿠키에서 토큰을 읽을 수 있다. 인프라 변경이라 1차 추천은 위 토큰 엔드포인트.
5. 검증(PR 2 완료 조건): 운영과 같은 두 호스트 구도의 스테이징에서 새 브라우저 첫 발급, `PATCH /api/players/me/`, 허용되지 않은 `Origin`의 POST 거부, CSRF 헤더 없는 POST 거부.

**자격 증명 쿠키.**

- 발급: `POST /api/players/` → `secret = token_urlsafe(32)`, `secret_hash`만 저장. `Set-Cookie: als_player=<credential_id>.<secret>; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=15552000`(180일). 본문 `{player_id, public_tag, display_name}`. 원문은 본문에 넣지 않는다.
- 만료 정합: 서버 `expires_at`은 사용 시 "마지막 사용 + 180일"로 연장한다(하루 1회까지만 DB 갱신). 연장할 때 같은 값으로 `Set-Cookie`를 다시 내려 쿠키 `Max-Age`와 서버 만료를 맞춘다.
- 해시 비교는 `hmac.compare_digest`. 응답에 `Cache-Control: no-store`. 쿠키는 `Secure`이고, 운영의 `DJANGO_SECURE_SSL_REDIRECT=1`(현재 환경 변수, 기본 꺼짐)·HSTS 설정을 확인한다.
- 관리자 강제 폐기(`revoked_at`), 기기별 폐기(`DELETE /api/players/me/credential`). 회전은 1차에서 하지 않는다.
- DRF 인증 클래스 `PlayerCredentialAuthentication`은 `authenticate_header()`를 구현해 자격 증명 오류를 **401**로 돌려준다. `players`·`scores` 뷰에만 적용하고 이벤트/계정 뷰의 인증 순서는 바꾸지 않는다.
- 오류 본문: 401 `{"code": "credential_invalid" | "credential_missing" | "credential_expired"}`, 403 `{"code": "player_banned" | "csrf_failed"}`, 429 `{"code": "throttled"}` + `Retry-After`.
- Vercel 프리뷰(`*.vercel.app`)는 다른 사이트라 쿠키가 가지 않는다. 프리뷰에서는 랭킹 제출을 끈다(D3).
- 헤더 방식(대안, 추천하지 않음): `Authorization: Player <credential_id>.<secret>` + localStorage. XSS 유출을 감수해야 하고 로그 마스킹이 필요하다.

**클라이언트 발급·재발급 규칙.**

- HttpOnly 쿠키는 스크립트가 읽을 수 없으므로, 앱 시작 시 `GET /api/players/me/`로 상태를 확인한다. 200이면 기존 Player, 401 `credential_missing`/`credential_expired`/`credential_invalid`면 발급한다.
- 403·429·5xx·네트워크 오류에서는 **재발급하지 않는다**(기록 분기·ban 회피 방지).
- 탭 동시 초기화: `navigator.locks.request("als-player-init", ...)` 안에서 `me` 확인 → 필요 시 발급을 한다. 락을 얻은 뒤 다시 `me`를 확인하므로 먼저 끝난 탭의 쿠키를 따른다. `navigator.locks`가 없는 브라우저에서 두 탭이 동시에 발급하면 Player가 2개 생길 수 있고, 마지막 `Set-Cookie`가 이긴다. 진 쪽 Player는 run이 없으므로 **허용하고 정리한다**: run·이름 변경이 없는 Player를 생성 30일 뒤 지우는 관리 명령(PR 2).
- 진행 중 run에서 401이 나면 그 run은 제출하지 않고 "기록 저장 불가"를 표시한다. 새 Player로 옛 run을 제출하지 않는다.

### 2.5 다계정과 남용 제한

- 자격 증명은 **남의 Player 이름으로 기록하는 것(Player 귀속 사칭)** 을 막는다. **같은 표시 이름을 쓰는 것(표시명 위장)** 은 막지 않으며, 상시 태그·변경 이력·신고로 대응한다.
- 다계정은 막지 못한다. IP 제한은 사람당 1개를 보장하지 못하고 공유 IP(NAT)에서 정상 사용자를 막을 수 있으므로 낮은 수준의 속도 제한만 두고, 랭킹 품질은 ban·flag 검토로 관리한다.
- 역할별 제한(설정값 예시): Player 발급 IP당 시간당 20, run 발급 Player당 분당 6, 점수 제출 Player당 분당 6.
- DRF 스로틀은 근사치이고 여러 gunicorn 워커가 같은 카운터를 보려면 **공유 캐시**(Redis `EVENT_REDIS_URL` 재사용)가 필요하다. Railway 프록시 뒤 실제 IP를 위해 `NUM_PROXIES`를 신뢰하는 프록시 수에 맞춘다. 새 경로가 켜진 상태에서 값이 0이면 `python manage.py check`가 `players.W001` 경고를 낸다.
- IP 카운터는 스로틀 창 길이의 캐시 TTL로만 보관하고 DB에 IP를 저장하지 않는다(D13).
- 기본 표시 이름은 `Player`이고 화면에는 `Player #7Q3K`처럼 태그가 한 번만 붙는다.

### 2.6 Google 연결

선택 기능이며 **기본 랭킹 전환(PR 1~8)의 범위가 아니다.** 계약이 계정 모델(`GoogleAccount.event_nickname` NOT NULL)과 OAuth 가입 흐름 변경을 요구하므로, PR 10a 착수 전에 6.3의 열린 결정을 확정한다.

---

## 3. 기록 검증

### 3.1 위협 모델과 보증 범위

| 공격 | 지금 | 1단계 후 | 재생 검증 후(7장) |
|---|---|---|---|
| 남의 닉네임/Player로 제출 | 가능 | 불가(자격 증명 필요) | 불가 |
| 같은 판 여러 번 제출 | 가능 | 불가(run 1회 소비) | 불가 |
| `curl`로 임의 점수 제출 | 가능 | run 발급 후에는 가능. 단 시간·상한·로그 정합성에 맞아야 함 | 위조 점수 거부 |
| 클라이언트 조작으로 점수 증가 | 가능 | 비현실적인 값만 flag | 거부 |
| 클리어 위조 | 가능 | 15분 미만 클리어 거부 | 거부 |
| 봇 자동 입력 | 가능 | 가능 | 가능(별도 경계, 7장) |
| 다계정 도배 | 가능 | 속도 제한·ban으로 완화 | 같음 |

1단계의 보증은 **소유·중복·형식·이상치 확인**이다. 내부적으로 앞뒤가 맞게 조작된 클라이언트 데이터는 통과한다. 화면·문서에서 1단계 통과 기록을 "검증됨"이라고 부르지 않는다.

### 3.2 제출 트랜잭션 계약

`POST /api/scores/runs/` (자격 증명 + CSRF) → `ScoreRun(status=issued, expires_at=issued_at+6h)` 생성, `{run_id, expires_at}` 반환.

`POST /api/scores/runs/<run_id>/submit/` (자격 증명 + CSRF, 새 경로 전용) 본문(PR 4부터 `playlog` 포함, PR 3a에서는 `playlog`가 없어도 되고 와도 무시). URL의 `run_id`와 본문 `run_id`가 다르면 400:

```json
{
  "run_id": "uuid",
  "score": 1235, "base_score": 823, "is_clear": true,
  "play_seconds": 912.34, "client_version": "2026.12.1",
  "playlog": {
    "kills_total": 0, "contact_hits": 0, "projectile_hits": 0,
    "shooter_contact_hits": 0, "shooter_projectile_hits": 0,
    "started_at": "...", "snapshots": []
  }
}
```

`request_digest`는 위 본문을 키 정렬 JSON으로 정규화한 SHA-256이다. PR 3a에서는 `run_id`(표준 UUID 문자열), `score`, `base_score`, `is_clear`, `play_seconds`(실수, 0은 0.0), `client_version`만 공백 없이 직렬화한다. `playlog`는 저장과 해시 계산에서 모두 제외한다.

**상태 전이표.** 모든 경우를 하나의 `transaction.atomic()`에서 처리한다. "쓰는 행"에 없는 행은 만들거나 바꾸지 않는다.

| # | 조건 | HTTP / `code` | 쓰는 행 |
|---|---|---|---|
| 1 | 본문 형식 오류(3.3 입력 규칙) | 400 `invalid_body` | 없음 |
| 2 | run이 없거나 다른 Player 소유 | 404 `run_not_found` | 없음 |
| 3 | run `issued`, 만료 | 410 `run_expired` | run: `rejected`, `reason_code=expired`, digest, 영수증 |
| 4 | run `issued`, 정합성 위반(클리어·시간, 3.3) | 422 `clear_mismatch` / `time_exceeds_wall_clock` | run: `rejected`, reason, evidence, digest, 영수증 |
| 5 | run `issued`, 통과 | 201(최고점 신규) / 200 | run: `accepted`, digest, 영수증 · attempt(`accepted`) · 로그 · 최고점 |
| 6 | run `issued`, 상한·로그 정합성 위반 | 200, `run_status=flagged` | run: `flagged`, reason, evidence, digest, 영수증 · attempt(`flagged`) · 로그(있으면) · 최고점 반영 없음 |
| 7 | run 이미 결정됨, 같은 digest | 저장된 `receipt_status` | 없음. 저장된 `receipt_body`를 돌려주되 응답의 `run_status`만 현재 run 상태로 갱신(관리자 판정 반영). Player와 자격 증명의 사용 시각·만료를 갱신하지 않고 쿠키도 재발행하지 않음 |
| 8 | run 이미 결정됨, 다른 digest | 409 `run_already_submitted` | 없음 |

- 3·4·5·6은 **조건부 UPDATE로 run을 소비**한다: `ScoreRun.objects.filter(id=run_id, player=request.player, status="issued").update(status=..., decided_at=now, reason_code=..., evidence=..., request_digest=..., receipt_status=..., receipt_body=...)`. 판정(상태·사유·evidence)은 UPDATE 전에 계산한다(입력은 본문과 run 행뿐). 영향받은 행이 0이면 run을 다시 읽어 2·7·8로 보낸다. 1이면 같은 트랜잭션 안에서 attempt·로그·최고점을 처리한 뒤 그 결과(`created`/`updated`/`kept`, 201/200)로 영수증(`receipt_status`, `receipt_body`)을 채우고 커밋한다. 재시도 요청은 커밋된 영수증만 본다. 조건부 UPDATE는 SQLite에서도 원자적이며, `select_for_update()`(SQLite에서 무효)에 의존하지 않는다.
- 3·4는 오류 응답이지만 예외를 던지지 않고 정상 커밋한다. 그래서 같은 요청을 재시도하면 7로 같은 410/422가 나온다(200/409로 바뀌지 않음).
- 5·6에서 attempt·로그·최고점 쓰기 중 예외가 나면 트랜잭션 전체가 롤백되어 run은 `issued`로 남고, 클라이언트는 같은 본문으로 재시도할 수 있다.
- 최고점(5만): `Score.objects.get_or_create(player=p, defaults={"score": new, "nickname": p.display_name})`. Django 내장 `get_or_create`는 경쟁 삽입의 `IntegrityError`를 자체 savepoint로 잡고 다시 읽는다(부분 유니크 제약이 근거). 새로 만들었으면 `created`. 아니면 `Score.objects.filter(player=p, score__lt=new).update(score=new, last_played_at=now)`의 영향 행 수로 `updated`/`kept`를 정하고, `kept`면 `filter(player=p).update(last_played_at=now)`로 활동 시각만 갱신한다(`update()`는 `auto_now`를 적용하지 않으므로 명시). `last_played_at`의 의미는 지금과 같이 "마지막으로 accepted 판을 제출한 시각"이다.
- 응답(영수증 본문): `{player_id, public_tag, display_name, nickname(=display_name), score, status: created|updated|kept|null, run_status: accepted|flagged|rejected, code?}`. flagged·rejected는 `status=null`.
- SQLite에서 두 트랜잭션이 먼저 읽고 동시에 쓰기 잠금으로 전환하면 한쪽이 실패할 수 있다. PR 3a는 run을 소비하는 조건부 UPDATE를 트랜잭션의 첫 쿼리로 실행한다. 만료 여부는 UPDATE의 `CASE`에서 같은 기준 시각으로 계산한다. 그 뒤 run을 읽어 소비 결과에 따라 영수증을 저장하거나 기존 판정을 반환한다.
- CI는 파일 기반 SQLite(`SQLITE_TEST_NAME`에 임시 테스트 DB 경로 지정)와 PostgreSQL 양쪽에서 별도 연결로 동일 run과 같은 Player의 다른 run을 병렬 제출한다. SQLite는 run 소비 직전, PostgreSQL은 run 소비 또는 최고점 생성·갱신 직전에 두 요청을 동기화한다. 저장 중 예외, 만료·거부, 정상 저장 후 응답 유실, 관리자 판정 후 재시도도 검증한다.

### 3.3 입력·시간·점수 검사

입력 규칙(위반 → 표 1번):

- `score`, `base_score`: JSON 정수(소수부 없음), 0 이상, 2^31-1 이하. 문자열·bool·NaN·Infinity 거부. 지금처럼 0으로 바꿔 저장하지 않는다.
- `play_seconds`: 유한 실수, 0 이상, 초 단위.
- `is_clear`: JSON bool.
- `client_version`: 점으로 구분한 세 정수(최대 32자)를 순서대로 비교한다. `SCORES_MIN_CLIENT_VERSION`(기본 `0.0.0`) 미만인 신규 제출은 400 `client_outdated`로 거부한다. 이미 결정된 run의 재시도는 기존 영수증 규칙을 따른다.
- 본문 전체 64KB 이하.

정합성 규칙(상수는 설정값):

- 클리어 점수: 브라우저는 `Math.round(baseScore * 1.5)`로 계산한다. 음이 아닌 정수에서 이것은 **`(3 * base_score + 1) // 2`** 와 같다(파이썬 `round()`는 짝수 반올림이라 쓰지 않는다). 경계: 짝수 base는 정확히 1.5배(`base=822 → 1233`), 홀수 base는 .5 올림(`base=3 → 5`, `base=823 → 1235`).
  - `is_clear`이면 `play_seconds >= CLEAR_TIME_SEC - 1` 이고 `score == (3*base_score+1)//2`. 아니면 `score == base_score`. 위반 → 표 4번 `clear_mismatch`.
- 시간: `play_seconds <= (now - issued_at) + 5초`. 게임 타이머는 일시정지·업그레이드 선택 시간을 빼므로 실제 경과보다 짧거나 같아야 한다. 위반 → 표 4번 `time_exceeds_wall_clock`.
- 만료: 발급 후 6시간 → 표 3번.
- 점수 상한: `base_score <= SCORE_BASE_ALLOWANCE + SCORE_MAX_PER_SECOND * play_seconds`. 위반 → 표 6번 `score_above_cap`.
  - 보정 표본: 기존 일반 랭킹 값(미검증)은 쓰지 않는다. 개발자가 직접 플레이한 정상 표본과, 일반 게임과 이벤트 게임의 점수 규칙 차이를 실제로 비교한 뒤에만 `EventRun` 점수를 쓴다. 비교 결과와 상수 근거는 PR 3b 본문에 남긴다.
- `flagged` 처리: 공개 랭킹에서 제외(3.5), 최고점 미반영. 관리자 승인 → 한 트랜잭션에서 run·attempt를 `accepted`로(조건부 UPDATE `status="flagged"`), 원래 `played_at` 유지, 최고점 조건부 갱신. 거부 → `rejected`로 바꾸고 attempt·로그를 지운다(run의 reason·evidence는 남음). 14일 안에 검토되지 않으면 관리 명령이 거부와 같은 처리를 한다(D11, PR 3b).
- 클라이언트 표시: `run_status=flagged`면 "기록 검토 대기", `rejected`면 사유별 안내.

### 3.4 플레이 로그 정합성 검사

**점수와 플레이 로그를 한 요청으로 저장**한다(3.2 본문의 `playlog`, PR 4).

- 입력 필드: `playlog` 안의 카운터(`kills_total`, `*_hits`), `started_at`, `snapshots`만 받는다.
- 파생 필드: `PlayLog.play_seconds`, `final_score`, `is_clear`, `ended_at`은 서버가 점수 본문과 서버 시각으로 채운다. 같은 요청의 값이므로 따로 비교하지 않는다.
- 소유·유일성: `PlayLog(player, score_run)` OneToOne으로 1 run 1 로그. 키는 2.3의 `player:`/`srun:` 규칙.
- 불변성: 새 경로 로그는 표 5·6번에서만 만들어지고 이후 갱신하는 API가 없다. 재시도(표 7번)는 아무것도 쓰지 않는다.
- 크기 한도: `snapshots` 최대 120개(기존과 같음), 카운터 각 0~10^6, 본문 64KB. 넘으면 표 1번.
- 대조 규칙(위반 → 표 6번 `playlog_mismatch`):
  - `len(snapshots)`가 `floor(play_seconds / 60)`과 ±1 이내(120개 잘림 고려). 60초 미만이면 0개.
  - 스냅샷 `t_sec`가 증가 순서이고 마지막 `t_sec <= play_seconds + 1`.
  - 마지막 스냅샷 `kills <= kills_total`.
- 로그 누락(`playlog` 없음, PR 4 이후 새 경로): 표 6번 `playlog_missing`. **attempt는 `flagged`로 저장하고 `PlayLog` 행은 만들지 않는다**(D12).
- 구 `POST /api/playlogs/`: 구 클라이언트용으로 유지하되 `score_run__isnull=True` 행만 조회·갱신하고 예약 접두어를 거부한다(2.3).
- 이 대조는 **클라이언트가 보낸 값 사이의 정합성 신호**일 뿐이다.

### 3.5 공개 기준과 랭킹 조회

**공통 공개 기준**은 `status`·`run` 칼럼을 만드는 **PR 3a에서** 기존 GET(닉네임 모드)과 이후 새 GET(Player 모드)에 똑같이 적용한다. 그래서 PR 3b가 `flagged`를 만들기 시작할 때 이미 기존 랭킹에서도 제외된다.

```text
공개(attempt) =
  (
      ( run IS NULL  AND (status IS NULL OR status = 'accepted') )   # 레거시: 구 프로세스·호환 경로·기존 데이터
   OR ( run IS NOT NULL AND status = 'accepted' )                     # 새 경로
  )
  AND ( player IS NULL OR player.is_banned = false )                 # ban은 두 갈래 전체에 적용
```

- 닉네임 모드(`SCORES_LEADERBOARD_BY_PLAYER=off`, PR 3a부터): 공개 attempt를 닉네임으로 중복 제거. 동명 Player는 합쳐진다(지금과 같은 품질).
- Player 모드(PR 7, 플래그 on): 공개 attempt 중 `player IS NOT NULL`만 대상으로 `player_id`로 중복 제거. 레거시는 백필되어 레거시 Player가 붙은 행만 나온다. 그래서 켜기 전에 최종 백필이 끝나야 한다(4.3).
- 정렬은 `-score, -played_at, -id`(같은 점수면 최근 기록 우선, `id`로 안정화). Player별 최고 행을 고른 뒤 전역 정렬하고 LIMIT. `DISTINCT ON` 대신 `Window(RowNumber())`로 SQLite·PostgreSQL 모두 지원.
- 응답 `[{player_id, public_tag, nickname(=현재 display_name), score, play_seconds, is_legacy}]`. 프론트는 태그를 항상 표시하고, 레거시 행에 "이전 기록"을 붙이며, 내 기록 강조는 `player_id`로 한다.
- 테스트(PR 3a·PR 7): 두 모드 각각에서 NULL 레거시 행(구 프로세스 INSERT 재현), 호환 경로 행, 백필된 레거시, flagged, ban된 새 경로 Player, ban된 레거시 Player의 노출 여부.

---

## 4. 기존 데이터 마이그레이션

### 4.1 원칙

- 스키마 변경은 **추가만** 한다(새 테이블, null 허용 칼럼). Railway는 마이그레이션 후에도 잠시 구버전 코드를 돌리므로, 구버전 코드가 새 스키마에서 계속 동작해야 한다.
- 기존 `nickname` 칼럼과 기존 행은 지우지 않는다.
- 배포 전 운영 DB 백업(Railway 스냅샷 또는 `pg_dump`)을 남긴다.

### 4.2 마이그레이션 의존 순서

| 마이그레이션 | 내용 | 의존 |
|---|---|---|
| `players.0001_initial` | `Player`, `PlayerCredential`, `PlayerNameChange` | `auth`(swappable `AUTH_USER_MODEL`) |
| `scores.0005_player_run` | `ScoreRun`, `ScoreAttempt.player/run/status`, `Score.player` + 부분 유니크 | `scores.0004`, `players.0001` |
| `playlogs.0003_player_run` | `PlayLog.player/score_run` | `playlogs.0002`, `players.0001`, `scores.0005` |
| `scores.0006_backfill_legacy_players` | 1차 백필(4.3) | `scores.0005`, `players.0001` |

데이터 마이그레이션은 역사 모델(`apps.get_model`)만 쓰고 현재 모델 코드를 import하지 않는다.

### 4.3 백필과 전환 순서

1. **PR 3a 배포 시점부터 쓰기를 구분한다.**
   - 인증 새 경로: `run`·`player`·`status` 채움.
   - 레거시 엔드포인트 `POST /api/scores/`(PR 3a 이후 코드, 쿠키 무시): `run=null`, `player=null`, `status=accepted`. 호환 경로의 `Score` 조회·갱신은 `player__isnull=True` 행으로 한정해, 같은 표시 이름을 쓰는 새 경로 Player의 최고점 행을 건드리지 않는다.
   - 마이그레이션 직후 잠시 도는 **구 프로세스**는 새 칼럼을 모르고 모두 NULL로 쓴다. 레거시 판별을 `run IS NULL`로 하므로(2.3) 이 행도 백필·공개 기준·누락 검사에 그대로 잡힌다.
   - 새 경로도 `ScoreAttempt.nickname`에 표시 이름 스냅샷을 채운다.
2. **백필 알고리즘**(`scores.0006`과 관리 명령 `backfill_legacy_players`가 같은 함수를 씀):
   - **단일 실행 보장**: 관리 명령은 PostgreSQL advisory lock(`pg_try_advisory_lock`)을 잡고, 못 잡으면 바로 종료한다. 레거시 Player의 자연키는 `legacy_nickname`(레거시 한정 부분 유니크)이라 동시에 돌더라도 같은 닉네임의 레거시 Player가 둘 생기지 않는다(`get_or_create`).
   - **시도 연결**: `ScoreAttempt`의 `run IS NULL AND player IS NULL` 행을 닉네임별로 레거시 Player에 연결한다. 이미 있는 레거시 Player는 재사용. 대소문자만 다른 닉네임은 별개.
   - **최고점 대표행**: 닉네임별로, 레거시 Player에 이미 연결된 대표 `Score` 행(있으면)과 `player IS NULL`인 같은 닉네임 후보 행들을 **함께 비교**해 최고(`score` 내림차순 → `last_played_at` 내림차순 → `id` 오름차순) 한 행을 고른다. 한 트랜잭션에서 레거시 Player 행을 잠그고(PostgreSQL `select_for_update`, 백필은 운영·스테이징 PostgreSQL에서만 실행), 대표가 바뀌면 기존 대표의 `player`를 먼저 null로 바꾼 뒤 새 대표에 연결한다(부분 유니크를 깨지 않음). 대표가 아닌 행은 `player=null`로 보존한다.
   - 배치 처리(예: 닉네임 500개 단위 트랜잭션). 조건이 `player IS NULL`이라 중단 후 재실행하면 남은 행만 처리한다. 원래 `played_at`·`created_at`·행 수는 바꾸지 않는다.
   - **자동 처리 한도(PR 6)**. 한 SQL 문에서 `ScoreAttempt`와 `Score`의 테이블 구분과 기본키를 합쳐 최대 501행만 읽는다. 합계가 500행을 넘으면 전체를 관리 명령으로 미룬다. 500행 이하면 그 목록 안에서만 시도와 최고점을 연결한다. 조회 뒤 들어온 행은 같은 닉네임이어도 다음 관리 명령에서 처리한다. 기본 배치는 닉네임 100개이며 운영 복원본 스테이징에서 한도와 잠금 시간을 확인한다.
   - **Railway 배포 순서**. `preDeployCommand`의 migrate 중에는 이전 프로세스가 계속 요청을 받는다. 구버전은 미연결 최고점을 읽은 뒤 기본키만으로 저장하므로 행 잠금을 기다린 뒤에도 이전 완료 행을 바꿀 수 있다. 백필끼리의 advisory lock은 이 쓰기를 막지 못한다. PR 6 코드는 미연결 조건과 읽은 점수를 UPDATE에서도 확인하고, 실패하면 다시 조회해 시도와 최고점을 한 트랜잭션에서 저장한다.
     1. 레거시 쓰기를 유지하는 기본 배포에서는 작은 데이터도 `0006` 적용만 기록하고 자동 처리를 생략한다. 이전 배포 종료와 진행 중 요청 소진(종료 후 gunicorn 타임아웃 이상)을 확인한 뒤 **새 코드에서** `python manage.py backfill_legacy_players`를 실행한다. migrate만 다시 실행해도 보류한 작업은 실행되지 않는다.
     2. 자동 처리를 쓰려면 **이전 릴리스에서 별도 배포로 먼저** `SCORES_WRITES_PAUSED=on` 또는 `SCORES_LEGACY_WRITES=off`를 적용하고 쓰기 가능한 프로세스와 요청을 모두 소진한다. 그 상태로 PR 6을 배포한다. 새 프로세스의 설정만으로 이전 요청의 종료 여부를 알 수 없으므로 플래그와 코드를 동시에 전환하지 않는다. 500행을 넘으면 이때도 관리 명령이 필요하다.
     3. 백필 후에는 이전 요청을 모두 소진해도 원래 PR 4·5의 자동 이름 계산 오류가 남는다. 쓰기 유지 복구는 4.4의 호환 조건을 충족해야 한다. 물리적 역방향 적용은 4.4에서 허용할 때만 쓰기를 정지하고 요청을 소진한 뒤 진행한다. 최종 누락 대조는 아래 3~5의 레거시 쓰기 종료와 배수 후에 수행한다.
3. **호환 쓰기 종료**: `SCORES_LEGACY_WRITES=off`(환경 변수). 레거시 엔드포인트의 POST와 구 `POST /api/playlogs/`는 410 `legacy_closed`를 돌려준다(GET은 유지). 새 경로는 영향 없음.
4. **배수(drain) 확인**: Railway는 환경 변수 변경 시 재배포하며, 새 배포가 healthy가 된 뒤 이전 배포를 내린다. 다음을 모두 확인한 뒤 다음 단계로 간다.
   - `/health/`가 현재 플래그 값(또는 배포 ID)을 돌려주도록 PR 8에서 확장하고, 이전 배포가 종료됐음을 Railway에서 확인.
   - 종료 후 gunicorn 요청 타임아웃(기본 30초)만큼 더 기다린다.
   - 플래그 적용 시각 `T` 이후 `run IS NULL`인 `ScoreAttempt` 생성이 0건.
5. **최종 백필 + 대조**: `backfill_legacy_players` 실행 후 다시 한 번 실행(두 번째 실행에서 변경 0건이어야 함). `run IS NULL AND player IS NULL` 시도가 0건인지 확인. 레거시 Player 수·연결 행 수·기간별 랭킹 상위 N을 리포트.
6. **새 랭킹 활성화**: `SCORES_LEADERBOARD_BY_PLAYER=on`.

3~6은 PR 8에서 운영 절차로 실행하고 단계별 통과 기준을 체크리스트로 남긴다.

PR 6 통합 테스트(하나의 시나리오): 같은 닉네임 `Score` 중복 2행 + 시도 → 1차 백필 → 구 프로세스 INSERT(새 칼럼 NULL) 재현 + 같은 닉네임의 더 높은 새 최고점 행 → 최종 백필(대표 교체 확인) → 재실행(변경 0건) → 두 실행 동시 시작(하나만 진행).

### 4.4 롤백

**플래그(PR 3a에서 모두 추가).**

| 플래그 | 기본값 | 효과 |
|---|---|---|
| `SCORES_LEGACY_WRITES` | on (PR 8에서 off) | off면 레거시 `POST /api/scores/`와 구 `POST /api/playlogs/`가 410 `legacy_closed` |
| `SCORES_NEW_PATH_ENABLED` | off | on일 때만 `POST /api/players/`, `POST /api/scores/runs/`, `.../submit/`가 열림. 판정 규칙(PR 3b)과 로그 결합(PR 4)이 배포된 뒤 PR 5와 함께 켠다. 그래서 PR 3a 단독으로는 검사 없는 새 쓰기가 생기지 않는다 |
| `SCORES_WRITES_PAUSED` | off | on이면 모든 쓰기(레거시·새 경로·플레이어 발급·이름 변경·자격 증명 폐기)가 503 `writes_paused`. 읽기는 유지하되 자격 증명 만료는 연장하지 않음 |
| `SCORES_LEADERBOARD_BY_PLAYER` | off (PR 8에서 on) | Player 모드 랭킹 |

**모드별 롤백 하한.**

| 모드 | 되돌릴 수 있는 가장 오래된 백엔드 릴리스 | 조건 |
|---|---|---|
| A. 쓰기 유지 | **PR 6 호환 검증을 마친 복구 이미지** | PR 4의 판정·로그 결합, PR 5의 경로 플래그 응답과 Player 일치 검사, PR 6의 자동 번호 예약과 미연결 행 조건부 갱신이 모두 필요하다. 검증된 복구 이미지가 없으면 모드 A를 금지한다 |
| B. 읽기 전용 | **PR 3a가 포함된 릴리스** | 되돌리기 **전에** `SCORES_WRITES_PAUSED=on`을 켜고, 대상 릴리스에서도 켜진 채로 둔다(PR 3a에 플래그가 있으므로 대상 이미지에서도 차단이 유지된다). 공개 기준(3.5)이 있어 flagged·ban은 계속 숨겨진다. 복귀할 때까지 쓰기를 받지 않는다 |
| C. PR 3a 이전 | **운영 옵션에서 제외** | 그 이미지에는 쓰기 차단 플래그도 공개 기준도 없어 POST를 막을 수 없고, 구 GET이 flagged·ban을 노출하며, 구 POST가 닉네임만으로 새 Player의 `Score`를 갱신할 수 있다. 지금 구조(Railway가 Django에 직접 연결)에는 이미지 밖에서 쓰기를 막거나 GET을 숨길 라우팅 계층이 없다. 그런 계층을 따로 두기 전까지는 쓰지 않는다. 예외는 `SCORES_NEW_PATH_ENABLED`가 한 번도 켜지지 않았고 flagged·ban·비레거시 Player 행이 0건인 경우뿐이다(아직 새 데이터가 없으므로 구 코드가 망가뜨릴 것이 없다) |

**백필 후 모드 A 복구 절차**

1. 원래 PR 4(`ec07558`)는 미연결 최고점만 훑는다. `Player1` 최고점 10을 백필한 뒤 해당 버전으로 돌아가 익명 점수 80을 보내면 다시 `Player1`을 부여하고 재백필이 두 시도를 같은 Player로 묶는다. 이 버전의 CSRF 응답에는 경로 플래그도 없다. 원래 PR 5도 연결된 번호를 제외한다. **두 원본 이미지는 모드 A에 사용하지 않는다.** 잘못 재발급된 뒤에는 문자열만으로 명시적 동명과 구별할 수 없으므로 쓰기와 백필을 멈추고 영향 범위를 확인한다.
2. 호환 소스 기준은 `2153ec0c82a781ca34eacf75d2ff39a4703d817c`이다. 이 SHA는 합성 DB에서 확인한 코드 기준이다. 배포 전에 장애 원인을 피할 수 있는 복구 이미지를 별도로 확보하고, 배포 가능한 이미지의 digest와 소스 SHA를 기록한다. 그 이미지와 실제 프런트 조합으로 아래 검증을 통과해야 한다. 현재 장애를 포함한 이미지, 검증하지 않은 재빌드나 이동 가능한 브랜치명만 있으면 모드 B를 사용한다.
3. 격리 DB에서 빈 이름으로 `Player1`을 만든 뒤 백필한다. 복구 후보를 띄워 `Player`와 빈 이름이 차례로 `Player2`, `Player3`이 되는지, 재백필해도 세 Player가 분리되는지 확인한다. 최고점 없이 시도만 백필된 번호도 예약한다. 사용자가 직접 입력한 `Player1`은 기존 정책대로 같은 레거시 키로 묶는다. 이 번호 계산은 동시에 도착한 두 익명 요청의 번호를 직렬화하지 않는다.
   - 32자 경계도 검증한다. `Player` 뒤에 9가 26개 붙은 마지막 번호까지는 기존처럼 최댓값에 1을 더한다. 다음 이름이 32자를 넘을 때만 최고점·시도·표시 이름·레거시 키에서 쓰이지 않은 가장 작은 양의 번호를 사용한다. 최고점이 있는 경우와 시도만 백필한 경우 모두에서 잘린 이름과 기존 기록이 합쳐지지 않아야 한다.
4. 후보의 `GET /api/players/csrf/`에서 `scores_new_path_enabled`가 설정에 맞는 JSON 불리언인지 on/off 양쪽을 검사한다. 신규 off에서 run 발급은 404, on에서 정상 발급·점수와 로그 저장은 201이어야 한다. 레거시 종료 시 구 점수·로그 POST는 410이어야 한다. 경로 플래그는 일시정지 여부를 나타내지 않는다. 쓰기 정지 중에는 이 값과 무관하게 503이 우선한다.
5. 모드 A는 백필을 멈추고 DB를 유지한 채 검증한 이미지와 확인한 플래그 조합으로만 전환한다. 이전 배포 종료와 요청 소진 후 배포 ID·이미지·경로 응답을 다시 대조한다. 불일치하거나 확인할 수 없으면 즉시 모드 B로 전환한다.

**호환 복구본이 없을 때의 모드 B**

1. 현재 호환 릴리스에서 먼저 `SCORES_WRITES_PAUSED=on`만 별도 배포한다. 백필·역함수와 관리자 변경도 중지한다. 이전 쓰기 가능 프로세스가 종료된 뒤 요청 타임아웃 이상 기다린다. 이 상태를 확인할 수 없다면 구버전으로 진행하지 않는다.
2. 현재 릴리스를 정지 상태로 유지하는 것이 우선이다. 코드 복귀가 꼭 필요하면 503 차단이 검증된 PR 3a 이상 대상에도 같은 정지 설정을 유지한다. 전환 전후 점수·로그·Player 발급·run 발급 및 제출·이름 변경·기기 폐기는 503 `writes_paused`, 랭킹 GET은 200이며 flagged·ban이 숨겨져야 한다. 예전 릴리스에서 경로 플래그가 누락돼도 쓰기를 재개하지 않는다.
3. 호환 릴리스를 정지 상태로 복구하고 비호환 프로세스 종료·요청 소진과 이미지·플래그·데이터 보존을 확인한 뒤에만 별도 배포로 정지를 해제한다. 비호환 버전이 쓰기를 받은 흔적이 있으면 해제와 재백필을 보류한다.

- 플래그 롤백: `SCORES_LEADERBOARD_BY_PLAYER=off`는 닉네임 모드로 돌아간다(flagged·ban은 계속 제외, 동명 Player만 합쳐짐). 호환 릴리스에서 `SCORES_LEGACY_WRITES=on`은 레거시 쓰기를 다시 받는다(`run=null`, `player=null`이라 이후 다시 백필 가능).
- **물리적 역마이그레이션의 경계는 날짜가 아니라 데이터**다. `POST /api/players/`는 PR 2에서 생기므로 PR 5 전이라도 실제 사용자 행이 생길 수 있다(그래서 `SCORES_NEW_PATH_ENABLED` 기본 off로 막는다). 되돌리기 직전에 운영 DB에서 확인한다.
  - `players.0001`: 비레거시 `Player`, `PlayerCredential`, `PlayerNameChange`가 모두 0건일 때만. 하나라도 있으면 되돌리지 않는다(레거시 Player는 아래 0006 역함수가 다룬다).
  - `scores.0005`/`playlogs.0003`: `ScoreRun`이 0건일 때만.
  - 그래도 필요하면 해당 테이블을 먼저 내보내고 복구 절차를 스테이징에서 검증한 뒤에만 한다.
- **`scores.0006` 역함수 범위**: `legacy_batch="0006"`이고 `legacy_modified=False`인 레거시 Player에 연결된 `run IS NULL` 시도·`Score`의 `player`만 null로 되돌리고, 그 Player 중 남은 참조가 없는 것만 지운다. 관리자 수정·이전·ban 같은 사람의 조치는 해당 레거시 Player에 `legacy_modified=True`를 남기므로(PR 3b·PR 9의 관리자 액션이 설정) 역함수가 건드리지 않고 건수만 출력한다. 이전으로 다른 Player에 옮겨진 시도는 애초에 조건에 걸리지 않는다. 관리 명령으로 실행된 최종 백필도 같은 `legacy_batch` 값을 쓴다.
- 스테이징 검증(PR 6·PR 8 완료 조건): 승인된 별도 PostgreSQL 스테이징에 운영 DB 복원 → 정방향 → 새 경로·레거시·구 프로세스 쓰기 → 플래그 롤백 → 모드 A(검증된 호환 복구 이미지)와 모드 B(사전 정지 후 PR 3a 이상) 각각 검증 → **대상 릴리스가 뜬 뒤에도** 자동 번호·경로 플래그(모드 A), 쓰기 차단(모드 B), flagged·ban 숨김과 행 수 보존 확인 → 호환 릴리스 복귀 → 백필 재실행. develop에는 운영 데이터를 연결하지 않는다.
- 최종 정리(호환 경로 제거, `Score.nickname` 의존 제거)는 안정화 후 별도 PR로 하고, 그 PR부터 모드 A·B 하한이 올라감을 명시한다.

### 4.5 레거시 기록 소유권

- **자동 회수는 하지 않는다**(D10). 브라우저에 남은 옛 닉네임이나 닉네임 문자열은 누구나 보낼 수 있는 값이라, 이를 증명으로 쓰면 먼저 요청한 사람이 남의 기록을 가져간다. 순위 제한·1회 제한도 기준이 기간마다 바뀌고 실제 주인을 배제할 수 있다.
- 레거시 기록은 레거시 Player 이름으로 계속 보이고 "이전 기록" 표시를 붙인다(D9). 레거시 시도는 원래 `played_at`을 유지하므로 1년 기간 랭킹에서 자연히 빠진다(재분류나 이전으로 시각을 갱신하지 않는다).
- 수동 이전은 오너가 원할 때만(PR 9, 선택): 독립적인 소유 증거(예: 과거 플레이를 증명하는 외부 자료)를 관리자가 확인한 경우에만 관리자 화면에서 이전하고, 감사 기록(누가·언제·근거·원본 값)을 남긴다. 원본 행은 보존한다.

---

## 5. 단계별 구현 계획

각 단계는 PR 하나 크기다. 앞 단계가 머지된 뒤 다음 단계를 시작한다. 모든 PR은 CI(`npm test`, `npm run test:assets`, event-server 테스트, `python manage.py check`, `python manage.py test`)를 통과해야 한다. 선행 결정이 필요한 PR은 표시했다.

### PR 1. 점수 API 현재 동작 테스트 고정

- 범위: 동작 변경 없음. `backend/scores/tests.py` 신설.
- 내용: POST 생성/갱신/유지, 닉네임 strip, 잘못된 점수→0·잘못된 시간→null, `PlayerN` 자동 이름, 길이 검증(한글 20/기타 32), GET 기본값(30d, 10), 알 수 없는 period, `limit` 상한 100, 같은 점수 시 최근 기록 우선, 닉네임 중복 제거.
- `limit<=0` 동작은 "현재 동작 고정" 테스트로 남기고, 바꿀지는 PR 7에서 결정(추천: 0 이하이면 기본값 10).
- 완료 조건: 현재 코드로 통과. 이후 PR의 회귀 기준.

### PR 2. `players` 앱: Player, 기기별 자격 증명, CSRF, 인증, 스로틀 (선행: D2, D3, D5)

- 파일: `backend/players/{models,views,urls,authentication,throttles,admin,tests}.py`, `backend/players/management/commands/purge_orphan_players.py`, `backend/players/migrations/0001_initial.py`, `backend/config/settings.py`(`INSTALLED_APPS`, 공유 캐시, 스로틀 비율, `NUM_PROXIES`), `backend/config/urls.py`(`api/players/`).
- 내용: 2.3~2.5. `GET /api/players/csrf/`, `POST /api/players/`, `GET/PATCH /api/players/me/`(이름 규칙, 변경 이력, 하루 1회 제한), `DELETE /api/players/me/credential`. 2.4-3의 엔드포인트에 `csrf_protect`와 JSON `csrf_failed` 응답. `POST /api/players/`는 `SCORES_NEW_PATH_ENABLED`가 off면 404(PR 3a에서 플래그가 생기기 전까지는 같은 의미의 설정값으로 닫아 둠). 태그 충돌 재시도. 슬라이딩 만료와 `Set-Cookie` 재발행. 고아 Player 정리 명령.
- 테스트: 원문 비밀값 미저장, 만료·폐기·위조 자격 증명 401과 `WWW-Authenticate`/본문 코드, ban 403, 429 + `Retry-After`, CSRF 토큰 없는/틀린 POST·PATCH·DELETE 403, 허용 안 된 `Origin` 403, 표시 이름 정규화(제어·양방향 문자, NFKC 후 길이, casefold 후 96자 이름 저장), 태그 충돌 재시도, 서버 만료 연장 시 쿠키 `Max-Age` 재발행, 인증 클래스가 이벤트/계정 뷰에 적용되지 않음.
- 완료 조건: 기존 테스트 통과. 2.4의 두 호스트 구도 스테이징 검증 통과(DRF 뷰의 기본 CSRF 면제와 데코레이터 순서 때문에 검사가 빠지지 않는지 쿠키를 쓰는 실제 브라우저 요청으로 확인).

### PR 3a. 스키마, run 발급, 원자적 제출, 공통 공개 기준 (플래그 뒤)

- 파일: `backend/scores/{models,views,urls,services,tests}.py`, `backend/scores/migrations/0005_player_run.py`, `backend/playlogs/{models,views}.py`, `backend/playlogs/migrations/0003_player_run.py`, `backend/config/settings.py`(4.4의 플래그 4개), `.github/workflows/ci.yml`(Django 잡에 PostgreSQL 서비스 추가).
- 내용:
  - 2.3 스키마, `POST /api/scores/runs/`, `POST /api/scores/runs/<run_id>/submit/`(새 경로 전용 URL, 자격 증명 + CSRF).
  - 3.2 상태 전이표 중 1·2·3·5·7·8번(판정 규칙이 아직 없으므로 4·6번은 PR 3b). `playlog` 필드는 받지만 무시.
  - 기존 `POST /api/scores/`는 레거시 전용으로 고정(인증 클래스 없음, 쿠키 무시, CSRF 대상 아님, 2.4-3).
  - 3.5 공통 공개 기준을 **기존 GET(닉네임 모드)에 적용**. Player 모드는 PR 7.
  - 4.3-1의 쓰기 구분, 레거시 `Score`의 `player IS NULL` 한정.
  - 구 `POST /api/playlogs/`의 예약 접두어 거부와 `score_run IS NULL` 한정(2.3).
  - 4.4의 플래그 4개. `SCORES_NEW_PATH_ENABLED`는 기본 off라 이 PR만 배포해서는 검사 없는 새 쓰기가 생기지 않는다.
- 요청별 동작(모든 경우 fallback 없음):

  | 요청 | `SCORES_LEGACY_WRITES` | `SCORES_NEW_PATH_ENABLED` | 결과 |
  |---|---|---|---|
  | 구 번들 `POST /api/scores/`(CSRF·쿠키 없음) | on | 무관 | 201/200 레거시 행 |
  | 구 번들 `POST /api/scores/` | off | 무관 | 410 `legacy_closed` |
  | `POST /api/scores/`에 `als_player` 쿠키·`run_id`가 붙어 옴 | on | 무관 | 쿠키·`run_id` 무시, 레거시 행(새 경로로 보내지 않음) |
  | 새 번들 `.../submit/`, 유효 자격 + 유효 CSRF | 무관 | on | 3.2 전이표 |
  | 새 번들 `.../submit/` | 무관 | off | 404 |
  | `.../submit/`, CSRF 헤더 없음 또는 틀린 토큰 | 무관 | on | 403 `csrf_failed`, 쓰기 없음 |
  | `.../submit/`, 자격 증명 없음/위조/만료 | 무관 | on | 401, 쓰기 없음 |
  | 모든 쓰기, `SCORES_WRITES_PAUSED=on` | 무관 | 무관 | 503 `writes_paused` |

- 테스트: 위 표 전부(구 번들·새 번들 요청 형태 × 플래그 on/off × CSRF 없음/틀린 토큰/정상 × 자격 없음/위조/정상), 3.2 마지막 항목의 동시성·재시도 시나리오, 만료 후 재시도가 계속 410, 정상 저장 후 응답 유실 재시도가 같은 영수증, 최초 최고점 `created`와 `Score` 초기값, 레거시 쓰기가 동명 새 경로 Player의 `Score`를 갱신하지 않음, 3.5 공개 기준(닉네임 모드), 구 프로세스 INSERT(새 칼럼 NULL) 행 공개, 플레이로그 구 API가 `score_run` 있는 행을 갱신하지 못함.
- 완료 조건: 플래그 off에서 PR 1 테스트 통과(공개 기준으로 의도적으로 바뀐 경우만 수정), SQLite/PostgreSQL 둘 다 통과.

### PR 3b. 판정 규칙과 flagged 검토

- 파일: `backend/scores/validation.py`, `backend/scores/admin.py`, `backend/scores/management/commands/expire_flagged_runs.py`, `backend/scores/tests.py`, `backend/config/settings.py`(상한 상수).
- 내용: 3.3 입력·클리어·시간·상한 규칙(전이표 4·6번), 사유 코드와 `evidence`, 관리자 승인/거부(조건부 UPDATE, 원래 시각 유지, 최고점 재계산), ban 액션, 14일 미검토 자동 거부 명령. 레거시 Player에 대한 관리자 액션은 `legacy_modified=True`를 남긴다.
- 테스트: 클리어 반올림(짝수 base 822→1233, 홀수 base 3→5·823→1235, 1234 거부), 클리어 899/900초, 시간 오차 ±5초, 상한 경계, 문자열·bool·NaN·큰 정수 400, 승인 후 최고점, 거부 후 랭킹·최고점 불변, 두 관리자 동시 처리, 판정 후 재요청이 현재 `run_status`를 담은 영수증.
- 완료 조건: 상한 상수 근거(3.3 보정 표본, 일반/이벤트 규칙 비교)가 PR 본문에 있음. flagged가 기존 GET에 나오지 않음(PR 3a 공개 기준).

### PR 4. 플레이 로그 결합 저장 (백엔드)

- 파일: `backend/scores/views.py`, `backend/playlogs/{models,views}.py`, `backend/playlogs/tests.py`(**신설**, 지금 플레이로그 테스트 파일 없음), `docs/playlogs.md`.
- 내용: 3.4. 전이표 5·6번 안에서 `PlayLog(player, score_run)` 생성, 입력/파생 필드 구분, 크기 한도, `playlog_mismatch`/`playlog_missing`.
- 테스트: 새 경로 로그 연속 2건(복합 유니크 충돌 없음), 같은 문자열 키를 가진 구·신 로그 공존과 구 API가 신 로그를 못 바꿈, 로그 누락 시 attempt `flagged`이고 `PlayLog` 없음, 같은 점수 요청 재시도 시 로그 1개, 60초 미만(스냅샷 0)·정확히 60초·±1·120개 잘림, 크기 한도 초과 400, 구 엔드포인트 기존 동작.
- 완료 조건: `docs/playlogs.md` 갱신.

### PR 5. 프론트엔드 전환

- 파일: `src/api/scoreApi.js`, `src/scenes/GameScene.js`, `src/ui/overlayUi.js`, `src/ui/nicknameOverlay.js`, `src/ui/leaderboardOverlay.js`, `tests/frontend/scoreApi.test.js`(신설).
- 내용: CSRF 토큰 초기화(2.4), `me` 확인 후 발급(탭 락), 시작 시 run 발급(메뉴 시작과 재시작 버튼 경로 모두), 점수+로그 한 요청 제출, `run_status`(flagged/rejected) 표시, 닉네임 확정 시 `PATCH /api/players/me/`, 태그 표시. run 발급 실패 시 게임은 시작하되 "이번 판은 기록되지 않음". 오프라인 보관 없음(D12).
- 테스트(`fakes.js` 패턴): 401만 재발급, 403/429/5xx 재발급 안 함, 403 `csrf_failed` 시 토큰 재수신 1회, 진행 중 run에서 401 시 제출 생략, 재시작 시 새 run, 이전 판의 늦은 응답이 새 판을 덮지 않음, **`EventGameScene`(`serverControlled: true`)에서 일반 run 발급·점수 제출·로그 전송이 없음**.
- 배포 순서: PR 3b·PR 4 백엔드가 운영에 있는 상태에서 이 프론트를 배포하고 `SCORES_NEW_PATH_ENABLED=on`. 이 시점부터 보존 대상 Player 행이 생기므로 4.4의 역마이그레이션 조건이 사실상 닫힌다.
- 완료 조건: `npm test` 통과, 두 호스트 구도 스테이징에서 새 브라우저 첫 판 저장 확인.

### PR 6. 레거시 백필

- 파일: `backend/scores/migrations/0006_backfill_legacy_players.py`, `backend/scores/backfill.py`(공용 함수), `backend/scores/management/commands/backfill_legacy_players.py`, `backend/scores/tests.py`.
- 내용: 4.3-2 알고리즘, 4.4 역함수, `schema_editor.connection.alias` 사용.
- 테스트: 4.3 끝의 통합 시나리오, 원래 시각·행 수 보존, 역함수가 새 경로 행·`legacy_modified` Player를 건드리지 않음, 역방향 후 재적용.
- 완료 조건: 스테이징 PostgreSQL 복원본에서 4.4 시나리오 통과, 실행 시간·잠금 시간·배치 크기 기록.

### PR 7. Player 모드 랭킹 (플래그 설치, 기본 off)

- 파일: `backend/scores/views.py`, `backend/scores/tests.py`, `src/ui/leaderboardOverlay.js`, `src/ui/overlayUi.js`.
- 내용: 3.5 Player 모드. 태그 상시 표시, 레거시 표시, 내 기록 강조. `limit<=0`을 기본값 10으로 바꾸는 결정 반영.
- 테스트: 3.5 공개 기준 표(Player 모드), 동명 두 Player 분리, 한 Player 여러 이름 1줄, 미백필 레거시 미포함, 동점·tie-breaker, 전역 정렬 후 LIMIT, SQLite·PostgreSQL 동일 결과.
- 완료 조건: 플래그 off라 운영 동작 불변.

### PR 8. 전환 (운영 절차 + 기본값 변경)

- 파일: `backend/config/settings.py`(플래그 기본값), `backend/config/urls.py`(`/health/`에 플래그·배포 ID), `backend/scores/management/commands/ranking_cutover_report.py`, `docs/ranking_cutover.md`(운영 체크리스트).
- 내용: 4.3-3~6 절차와 통과 기준.
- 전환 시작 지표(D16, 리포트 명령이 DB에서 계산. PR 5 배포 시각 이후, 최근 7일):
  - 호환 경로 비율 = `run IS NULL`인 `ScoreAttempt` 수 / 전체 `ScoreAttempt` 수 < X%.
  - 거부 비율 = `rejected`인 `ScoreRun` 수 / 결정된 `ScoreRun` 수 < Y%.
  - flagged 비율 = `flagged`인 `ScoreRun` 수 / 결정된 `ScoreRun` 수 < Z%.
  - 분모(새 경로 결정 run)가 최소 표본(예: 200) 미만이면 판단하지 않고 기간을 늘린다. 0건이면 전환하지 않는다.
- 롤백 절차: 4.4. 플래그별로 무엇이 노출되는지 체크리스트에 적는다.
- 테스트: 운영과 같은 두 호스트 구도에서 구 번들·새 번들 × `SCORES_LEGACY_WRITES` on/off × CSRF 없음/틀린 토큰 조합(PR 3a 표와 같은 기대값), 레거시 종료 후 새 경로 정상 동작, 리포트 명령의 분자·분모와 표본 부족 처리, 4.4 스테이징 롤백 시나리오(모드 A·B).

### PR 9 (선택). 레거시 수동 이전 도구 (선행: D10)

- 기본 결정은 "하지 않음". 채택 시: 관리자 액션, 감사 기록, 원본 보존, 동시 이전 방지(조건부 UPDATE), 대상 레거시 Player에 `legacy_modified=True`.

### PR 10a·10b (선택). Google 연결

- 기본 전환 범위 밖. 6.3의 열린 결정을 오너가 확정한 뒤 별도 설계 보강과 함께 착수한다. 10a는 백엔드 계약, 10b는 브라우저 흐름(연결 실패·취소·로그아웃·진행 중 run 처리 포함, 브라우저 테스트가 완료 조건).

### PR 11 이후 (공통 엔진 의존). 재생 검증

- 지금은 로드맵이다. 공통 엔진 확정 뒤 별도 설계 보강을 거쳐 (1) 엔진 사양·결정성 fixture(같은 시드·입력 → 같은 결과), (2) 입력 로그 포맷·제출·크기 제한, (3) 재생 작업 큐·멱등성·실패 재시도, (4) 판정 상태와 랭킹 노출 정책을 각각 PR로 나눈다. 7장 참고.

---

### 5.1 구현 시 주의 (최종 리뷰 기록)

범위를 바꾸지 않는 구현 메모다.

- 공개 기준 Q 식은 (레거시 OR 새 경로) 전체에 ban 조건을 AND 한다(3.5 의사식 괄호). ban된 레거시 행 테스트로 확인.
- 영수증은 run 소비 UPDATE 뒤, 같은 트랜잭션 안에서 attempt·로그·최고점 결과로 채운다(3.2). `request_digest` 정규화는 PR 3a(로그 없음)와 PR 4(로그 포함) 사이에서 버전별로 안정적이어야 한다.
- CSRF 토큰 GET은 `Cache-Control: no-store`. DRF `APIView`의 기본 CSRF 면제와 데코레이터 순서 때문에 검사가 빠지지 않는지 실제 쿠키 요청으로 테스트.
- 백필: 데이터 마이그레이션과 관리 명령이 같은 배타 잠금 아래 돌거나 운영 중 동시 실행을 막는다. PostgreSQL에서 배치 커밋이 필요하면 바깥 마이그레이션 트랜잭션(`atomic = False`)과 배치 트랜잭션 경계를 나눈다. 배수 시각 `T`는 "새 배포 healthy" 시각이 아니라 "이전 배포 종료 + 진행 중 요청 소진" 시각으로 잡는다.
- PlayLog 테스트: 기존 복합 유니크 때문에 같은 두 문자열 키의 중복 행 fixture는 만들 수 없다. 운영에 예약 접두어(`player:`, `srun:`) 값이 이미 있는지 먼저 확인하고, "예약 키로 갱신하려는 구 API 요청 거부"와 "정상 구·신 로그 공존"을 별도 테스트로 둔다.
- `Player.user` 칼럼과 계정당 유일 제약은 PR 10a에서 추가한다(2.3 모델의 `user`는 PR 10a 시점 칼럼). PR 1~8에서 이벤트 가입 경로는 바꾸지 않는다.

## 6. 위험과 오너가 정할 선택지

### 6.1 위험

| 위험 | 영향 | 완화 |
|---|---|---|
| 저장소·쿠키 삭제로 기록을 잃음 | 사용자 불만 | 안내 문구, Google 연결(선택, PR 10a·10b)로 복구 |
| 다계정 도배 | 랭킹 품질 | 역할별 속도 제한, ban, flagged 검토 |
| 공유 IP에서 정상 사용자가 제한됨 | 참여 저하 | 낮은 제한값, 429 안내, 지표 관찰 |
| 상한 오탐 | 정상 고득점 누락 | 거부 대신 flagged + 검토 |
| 구 클라이언트 캐시 | 전환 시 제출 실패 | 레거시 엔드포인트 유지(CSRF 대상 아님), 지표 기준 전환(PR 8) |
| 구버전 코드로 롤백 시 flagged 노출 | 랭킹 오염 | 플래그 롤백 우선, 코드 롤백은 감수 가능할 때만 |
| 백필이 배포 시간 초과 | 배포 실패 | 스테이징 측정, 관리 명령 분리 |
| Vercel 프리뷰에서 쿠키 미전송 | 프리뷰 테스트 불가 | 프리뷰 제출 비활성 또는 스테이징 도메인 |
| 1단계를 "검증됨"으로 오해 | 신뢰 과장 | 문구에 "검증" 사용 금지(3.1) |
| 표시 이름 유사 문자 사칭 | 혼란 | 태그 상시 표시, 신고, 변경 이력 |

### 6.2 결정 항목

| ID | 질문 | 선택지 | 추천 (3차) | 담당 PR |
|---|---|---|---|---|
| D1 | 식별 방식 | A/B/C/D | **D**: Player 단위, B 먼저, 연결은 후속 | 2 |
| D2 | 닉네임 정책 | 조건부 태그 / 상시 태그 / 정규화 유니크 | **상시 고정 태그** + 2.2 이름 규칙. 기본 이름 `Player`(태그는 한 번만 표시) | 2 |
| D3 | 자격 증명 전달 | 쿠키 + CSRF / 헤더 + localStorage | **HttpOnly 쿠키 + CSRF 토큰 엔드포인트**(2.4). 대안으로 같은 출처 프록시. Vercel 프리뷰는 제출 끔 | 2 |
| D4 | Google 연결 시 기존 Player | 유지 / 병합 | **병합 없음** (PR 10a 착수 시 6.3과 함께 확정) | 10a |
| D5 | Player 위치 | 새 앱 / `scores` 안 | **새 앱 `players`** | 2 |
| D6 | 이벤트·일반 닉네임 | 통합 / 분리 | **분리** (연결 시 세부는 6.3 열린 결정) | 10a |
| D7 | 재생 검증 도입 후 미검증·레거시 | 제외 / 구분 표시 | 그때 결정. 잠정: 별도 "검증됨" 탭 | 11+ |
| D8 | 랭킹 표시 이름 | 현재 / 제출 당시 | **현재 이름**, 하루 1회 변경, 이력 보존, 신고 시 스냅샷 표시 | 2, 7 |
| D9 | 레거시 노출 | 계속 / 숨김 | **계속 + "이전 기록" 표시**, 원래 시각 유지 | 7 |
| D10 | 레거시 회수 | 자동 / 수동 / 없음 | **없음(기본)**. 수동 이전은 오너 선택 | 9 |
| D11 | 상한 위반 | 거부 / flagged | **flagged**. 사유 코드·`evidence` 보존, 14일 미검토 시 관리 명령이 자동 거부, 승인 시 원래 시각 유지·최고점 재계산 | 3b |
| D12 | 로그 누락·오프라인 | flagged / 거부 / 로컬 보관 | **누락은 attempt `flagged` + `PlayLog` 행 없음**. 오프라인 보관 없음 | 4, 5 |
| D13 | 데이터 보존 | | **IP: 스로틀 창 길이의 캐시 TTL만**. `ScoreRun.evidence`: 결정 후 180일 뒤 관리 명령이 비움(사유 코드는 유지). 공개 태그: Player 삭제 전까지 유지·재사용 안 함. 레거시 원본: 무기한 | 2, 3b |
| D14 | 계정 삭제 시 | | 6.3 열린 결정 | 10a |
| D15 | 일반 전용 연결이 이벤트 닉네임을 예약하는가 | | 6.3 열린 결정 | 10a |
| D16 | 전환 지표 X/Y/Z와 최소 표본 | | 오너가 수치 확정(정의는 PR 8) | 8 |

### 6.3 Google 연결: PR 10a 착수 전 확정할 열린 결정

**왜 기본 전환에서 빼는가.** 연결은 정상 랭킹 전환(PR 1~8)의 선행 조건이 아니다. 그리고 확정하려면 계정 쪽 변경이 필요하다. 현재 OAuth는 첫 로그인에서 이벤트 닉네임 가입을 끝내야 `User`·세션이 생기고(`backend/accounts/views.py`), `GoogleAccount.event_nickname`은 NOT NULL이다. 일반 전용 연결을 열면 이 모델과 가입 흐름, 이벤트 최초 닉네임 부여 상태를 다시 설계해야 한다. 그래서 이 문서는 아래를 **결정이 아닌 PR 10a의 선행 조건**으로 남긴다.

정해진 원칙(2차에서 유지):

- 계정당 대표 Player 1개(`Player.user` 부분 유니크), 기록 병합 없음(D4), 연결·해제·복구·폐기 감사 기록.

확정해야 할 항목:

1. **교차 계정 동시 연결.** 같은 익명 Player를 두 계정이 동시에 연결하면 마지막 저장이 앞선 결정을 덮을 수 있다. 후보: 조건부 UPDATE `Player.objects.filter(id=p, user__isnull=True).update(user=u)`의 영향 행 수로 승패 판정 + 계정 쪽 부분 유니크 충돌(`IntegrityError`)은 409. 테스트: 두 계정 동시 연결, 한 계정 두 Player 동시 연결.
2. **작업별 요건.** link·unlink·복구(대표 Player 자격 발급)·기기별 폐기 각각에 대해 Google 세션, Player 자격 증명, 소유권(대표 Player의 `user`가 세션 사용자), CSRF 중 무엇이 필요한지 표로 확정.
3. **단일 쿠키와 진행 중 run.** 기기에는 `als_player` 쿠키가 하나뿐이라, 복구로 대표 Player 자격으로 바꾸면 원래 Player의 진행 중 run을 제출할 수 없다. 후보: 진행 중 run이 끝날 때까지 복구를 막거나, 사용자 확인 후 run을 명시적으로 버린다.
4. **일반 전용 가입과 이벤트 닉네임.** 닉네임 없이 `User`를 만드는 경로를 열지, 연 뒤 이벤트 첫 참여 때 닉네임을 어떻게 받을지(`event_nickname` nullable 전환 또는 별도 상태). D15(예약 여부)도 여기서 정한다.
5. **계정 삭제(D14).** 연결 해제 후 Player 익명화(`display_name="Player"`)와 기록 보존을 유지하려면 그 Player의 **모든 자격 증명도 폐기**해야 한다(남은 기기가 익명화된 Player로 계속 쓰지 않도록).
6. **ban 승계와 탈취 대응.** ban된 Player의 연결·복구 금지, 계정 로그인으로 모든 자격 증명을 폐기하고 현재 기기에만 새로 발급하는 흐름.
7. **PR 10b 완료 조건.** 연결 실패·취소·로그아웃·진행 중 run 처리의 브라우저 테스트.

## 7. 열린 질문 (공통 엔진 설계와 겹치는 부분)

아래는 `docs/design/common_engine.md`의 결정에 따라 달라지므로 이 문서에서 정하지 않는다.

1. 일반 게임 전체 규칙(배지, 보스, 아이템, 업그레이드)이 공통 엔진으로 옮겨져 **결정적·고정 틱**으로 실행되는가? 지금 일반 게임은 가변 `dt`와 `Math.random`/`Phaser.Math` 난수에 의존하는 곳이 있다(`GameScene.js`, `bossSystem.js` 등). 그렇지 않으면 재생 검증은 불가능하고 1단계까지만 가능하다.
2. 일반 게임을 이벤트처럼 **실시간 권위 서버**로 돌릴지, **사후 재생**으로 할지. 비용과 지연 허용 정도가 다르다.
3. 입력 로그 포맷(틱 번호 + 키 상태 변화, 선택, 일시정지)과 크기·틱 수·이벤트 수 상한, 종료 상태 정의.
4. 재생 실행 위치(event-server와 같은 Node 런타임 / Django)와 작업 큐(Redis), 큐 길이 한도, 재생 작업 멱등성, 실패 재시도.
5. 규칙 버전 고정: run 발급 시 시드와 규칙(엔진) 버전을 run에 고정하고, 서버는 그 버전 엔진으로 재생. 구버전 지원 기간.
6. 시드 공개 시점과 재발급: run 발급 시 시드를 주면 미래 스폰을 미리 계산할 수 있다. 좋은 시드가 나올 때까지 run을 재발급하는 "시드 고르기"를 막는 정책(발급 속도 제한, 미제출 run 비율 감시 등).
7. 서버 경과 시간 검사: 재생으로 계산한 게임 시간이 실제 경과(제출 시각 - 발급 시각)보다 길면 거부(빠르게 감기 방지).
8. 유효한 자동 입력(봇)은 재생 검증으로 막을 수 없다. 허용할지, 별도 탐지를 둘지는 오너 정책.
9. 이벤트 `EventRun`과 일반 `ScoreRun`을 하나의 run 개념으로 합칠지. 이 문서는 합치지 않는 것을 전제로 한다.
