# 랭킹 사용자 식별자 전환과 기록 검증 설계

상태: 초안 (설계만, 코드 변경 없음)
대상: 일반 게임 랭킹(`backend/scores`), 플레이 로그(`backend/playlogs`), 이벤트 랭킹(`backend/events`, `event-server`)
관련 문서: `docs/playlogs.md`, `docs/event_operations.md`, `docs/design/common_engine.md`(다른 작업에서 작성 예정)

## 0. 요약

- 지금 일반 랭킹은 **닉네임 문자열이 곧 사용자**다. 누구나 아무 닉네임으로 아무 점수나 `POST /api/scores/`에 보낼 수 있고, 서버는 그 값을 그대로 저장한다.
- 이벤트 랭킹은 이미 **Google 계정(`User`)이 사용자**이고 점수는 **event-server가 입력만 받아 직접 계산**한다. 즉 이 문서가 목표로 하는 구조의 완성형이 이벤트 쪽에 이미 있다.
- 추천안:
  1. 일반 랭킹에 **서버가 발급하는 익명 플레이어(`Player`) + 서명된 플레이어 토큰**을 도입한다. 닉네임은 `Player.display_name`(표시용)으로만 쓴다.
  2. Google 로그인은 **선택적 계정 연결**로 붙인다. 이벤트용 `GoogleAccount`와 같은 `User`에 묶는다.
  3. 점수 검증은 단계적으로 강화한다: (1단계) 서버 발급 run 토큰 + 상한·속도·중복 검사 → (2단계) 공통 엔진이 생기면 입력 로그 서버 재생 검증. 2단계는 공통 엔진 설계에 달려 있어 열린 질문으로 남긴다.
  4. 기존 닉네임 기록은 닉네임별로 "레거시 플레이어"를 만들어 옮기고, 기존 `nickname` 칼럼은 한동안 지우지 않아 롤백할 수 있게 한다.

---

## 1. 현재 구조 조사

### 1.1 일반 게임 점수 제출 경로

1. 메인 메뉴에서 닉네임 오버레이(`src/ui/nicknameOverlay.js`)가 닉네임을 받는다.
   - `localStorage["A_lonely_green_slime_nickname"]`에 저장한다.
   - 빈 값이면 `""`로 시작한다(서버가 `PlayerN` 자동 이름을 붙인다).
   - 클라이언트 검증: 2자 이상, 한글 포함 시 20자 이하, 그 외 32자 이하.
2. 게임 종료 시 `GameScene.endGame()`(`src/scenes/GameScene.js`)이
   - 클리어면 점수에 1.5배를 곱해 `finalScore`를 만들고,
   - `submitPlayLog(...)`로 플레이 로그를 보내며,
   - `window.showGameOverOverlay(score, isClear, baseScore, playSeconds)`를 호출한다.
3. `showGameOverOverlay`(`src/ui/overlayUi.js`)가 `submitScore(nickname, score, playSeconds)`(`src/api/scoreApi.js`)를 **자동 호출**한다.
4. 요청: `POST /api/scores/` JSON `{nickname, score, play_seconds?}`. 인증·서명·CSRF·토큰 없음.

### 1.2 일반 게임 백엔드 (`backend/scores`)

모델(`backend/scores/models.py`):

| 모델 | 필드 | 용도 |
|---|---|---|
| `Score` | `nickname`(32), `score`, `created_at`, `last_played_at` | 닉네임당 전체 최고점 1행. **유니크 제약 없음**(코드에서 `filter(...).first()`로만 처리) |
| `ScoreAttempt` | `nickname`(32, index), `score`(index), `play_seconds`(nullable), `played_at` | 매 판 1행. 기간 랭킹의 원천 |

`score_list` 뷰(`backend/scores/views.py`):

- `POST`
  - `score`는 `max(0, int(...))`만 한다. **상한 없음**.
  - `play_seconds`는 `max(0.0, float(...))`만 한다. 점수와의 정합성 검사 없음.
  - 닉네임이 `""` 또는 `"Player"`면 `_generate_auto_player_nickname()`이 `Score` 전체에서 `^Player(\d+)$`를 훑어 `Player{max+1}`을 만든다. 동시 요청 시 같은 번호가 나올 수 있다(락 없음).
  - 그 외 닉네임은 길이만 검사한다(`_validate_nickname`). 대소문자·공백·유니코드 정규화·예약어 검사 없음.
  - `ScoreAttempt`를 만들고, `Score`는 닉네임 기준으로 생성/갱신/유지(`created`/`updated`/`kept`)한다.
- `GET ?period=7d|30d|1y&limit=N(<=100)`
  - `ScoreAttempt`에서 기간 내 기록을 점수순으로 훑으며 **닉네임별 첫 행**만 남겨 `[{nickname, score, play_seconds}]`를 돌려준다(`_get_period_leaderboard`). 파이썬 루프로 중복 제거를 한다.
  - `Score` 모델은 현재 조회에 쓰이지 않는다(관리자 화면과 POST 응답에서만 쓰인다).
- 레이트 리밋·스로틀 설정 없음(`REST_FRAMEWORK` 설정 없음).
- 테스트 파일 없음(`backend/scores/tests.py` 없음).

### 1.3 플레이 로그 (`backend/playlogs`)

- 클라이언트가 `localStorage["als_anonymous_id"]`에 `anon_<uuid>`를 만들어 보관하고(`getOrCreateAnonymousId`), 판마다 `run_<uuid>`를 만든다.
- `POST /api/playlogs/`가 `(anonymous_id, run_id)` 유니크로 `update_or_create` 한다. 역시 인증 없음.
- **점수 제출과 플레이 로그가 연결되어 있지 않다.** `submitScore`는 `anonymous_id`·`run_id`를 보내지 않는다. 같은 판의 점수와 로그를 서버에서 짝지을 수 없다.
- 즉 "브라우저 단위 익명 ID"라는 개념은 이미 있지만 클라이언트가 스스로 만든 값이라 증명력이 없다.

### 1.4 이벤트 게임 경로

1. Google OAuth(PKCE + nonce) 로그인(`backend/accounts/views.py`) → 첫 로그인 시 이벤트 닉네임을 정해 `GoogleAccount`(`google_sub` 유니크, `event_nickname` 유니크) 생성. 닉네임은 변경 불가(`nickname_locked_at`).
2. 동의(`EventConsent`) 후 `POST /api/events/entry/`가 `EventRun`(UUID, `seed`)을 만들고 Redis에 60초짜리 일회용 티켓을 넣는다(`events/services.py: make_ticket`).
3. 브라우저는 event-server WebSocket에 티켓만 보낸 뒤 **방향키 입력/선택/일시정지 메시지만** 보낸다. 시간·이동·스폰·피해·점수는 `event-server/game-core.js`(`EventGameCore`, `src/core/*` 공유 규칙 사용)가 서버에서 계산한다.
4. 종료 시 event-server가 결과를 `EVENT_INTERNAL_SECRET` HMAC으로 서명해 `POST /api/events/internal/finalize/`로 보낸다. Django는 서명을 검증하고 `ACTIVE` 런만 `FINISHED`로 바꾼다(멱등). 실패한 결과는 Redis에 보관했다가 `replay-result.js`로 재전송한다.
5. 랭킹: `GET /api/events/leaderboard/`가 `ranking_rows(event, kind)`로 **`user_id` 기준** 최고점/합계를 계산하고, 표시만 `google_account.event_nickname`으로 한다.

정리하면 이벤트는 "입력 재생 검증"이라기보다 **실시간 권위 서버(authoritative server) 시뮬레이션**이다. 서버가 처음부터 직접 돌리므로 클라이언트 점수를 믿을 필요가 없다. 대신 판마다 서버 CPU와 WebSocket 연결이 필요하다.

### 1.5 닉네임 처리 비교

| 항목 | 일반 랭킹 | 이벤트 랭킹 |
|---|---|---|
| 사용자 키 | 닉네임 문자열 | `User.id` (Google `sub`) |
| 닉네임 유일성 | 없음(같은 닉네임 = 같은 사람으로 합쳐짐) | `event_nickname` 유니크, 가입 시 대소문자 무시 중복 검사 |
| 닉네임 변경 | 매 판 자유 | 불가 |
| 자동 이름 | `PlayerN` (경쟁 조건 있음) | 없음 |
| 점수 출처 | 클라이언트 값 그대로 | event-server 계산 |

### 1.6 현재 문제 목록

1. **충돌**: 서로 다른 두 사람이 같은 닉네임을 쓰면 기록이 하나로 합쳐지고, 기간 랭킹에서 한 명만 보인다.
2. **사칭**: 상위권 닉네임으로 낮은 점수를 보내도 `Score` 최고점은 유지되지만, 높은 가짜 점수를 보내면 그 사람의 기록을 덮어쓴다.
3. **중복**: 한 사람이 닉네임을 바꿔 가며 여러 줄을 차지할 수 있다.
4. **점수 위조**: `curl` 한 줄로 임의 점수를 넣을 수 있다. 상한·속도·재전송 방지 없음.
5. **`PlayerN` 경쟁 조건**: 동시에 익명 제출이 오면 같은 `PlayerN`이 두 사람에게 붙는다.
6. **판 단위 연결 없음**: 점수와 플레이 로그를 짝지을 수 없어 사후 감사도 어렵다.

---

## 2. 사용자 식별자 방식

### 2.1 후보

| 후보 | 설명 | 장점 | 단점 |
|---|---|---|---|
| A. 클라이언트 생성 익명 ID (지금 `anonymous_id` 그대로) | 브라우저가 UUID를 만들어 보냄 | 구현 0에 가까움, 가입 마찰 없음 | 서버가 발급하지 않아 **아무 문자열이나 보낼 수 있음**. 남의 ID를 알면 사칭 가능. 증명력 없음 |
| B. 서버 발급 익명 플레이어 + 서명 토큰 | 첫 방문 시 서버가 `Player`를 만들고 서명된 토큰(또는 비밀값)을 돌려줌. 이후 요청은 토큰으로 인증 | 가입 마찰 없음. 토큰 없이는 남의 기록에 쓸 수 없음. 닉네임과 분리됨 | 브라우저 저장소 삭제·기기 변경 시 기록을 잃음. 한 사람이 토큰을 여러 개 만드는 것(다계정)은 막지 못함 |
| C. 계정 로그인 필수 (Google) | 이벤트처럼 Google 로그인 후에만 랭킹 등록 | 사람 단위 식별이 가장 강함. 기기 간 이동 가능. 이미 OAuth 구현 있음 | 가입 마찰로 랭킹 참여율 급감 우려. 개인정보(이메일) 보관 범위가 넓어짐 |
| D. B + 선택적 계정 연결 | 기본은 B, 원하면 Google 로그인으로 익명 플레이어를 계정에 연결 | 마찰 없이 시작, 원하는 사람만 기기 간 이동·복구. 이벤트 계정과 통합 가능 | 구현량이 B보다 많음. 연결/병합 규칙을 정해야 함 |
| E. 기기 지문(fingerprint) | 브라우저 특성으로 ID 추정 | 저장소 삭제에도 유지 | 부정확하고 개인정보·브라우저 정책 문제. **채택하지 않음** |

### 2.2 추천안: D (서버 발급 익명 플레이어 + 선택적 Google 연결)

- 1차 구현은 B까지만 한다. Google 연결(D)은 별도 단계로 뒤에 둔다.
- 닉네임은 **표시 전용**이다. 랭킹 집계·중복 제거·최고점 갱신은 모두 `player_id`로 한다.
- 닉네임 유일성은 강제하지 않는 것을 기본으로 한다(같은 닉네임 두 명이 랭킹에 각각 보일 수 있음). 대신 사칭 완화를 위해 아래 중 하나를 고른다(6장 결정 항목 D2):
  - (추천) 표시 시 같은 닉네임이 여러 명이면 짧은 구분자(`player.public_tag`, 예: `#7Q3K`)를 붙인다.
  - 또는 닉네임을 대소문자·NFKC 정규화 기준 유니크로 만든다(선점 문제 발생).

### 2.3 데이터 모델 (제안)

새 앱 `backend/players`(또는 `scores` 안에 둘 수도 있음. 6장 D5):

```text
Player
  id                UUID PK
  public_tag        char(4~6), 표시용 구분자, unique
  display_name      char(32)        # 표시용 닉네임
  display_name_norm char(32), index # NFKC + casefold, 검색/중복표시용
  user              FK(User, null)  # Google 연결 시
  token_hash        char(64), unique # 플레이어 비밀값의 SHA-256 (원문은 저장하지 않음)
  is_legacy         bool            # 마이그레이션으로 만든 레거시 플레이어
  legacy_nickname   char(32, null)  # 원래 닉네임 (레거시만)
  created_at, last_seen_at
  is_banned         bool

ScoreRun                 # "판" 단위. 서버가 시작 시 발급
  id                UUID PK
  player            FK(Player)
  issued_at         datetime
  submitted_at      datetime null
  status            issued | accepted | rejected | flagged
  score             int null
  play_seconds      float null
  is_clear          bool
  client_version    char(32)
  reject_reason     char(64) blank
  seed              char(64) blank  # 서버 재생 검증 단계에서 사용 (열린 질문 참고)
```

- `ScoreAttempt`에 `player`(FK, null 허용)와 `run`(FK `ScoreRun`, null 허용) 칼럼을 추가한다. 기존 `nickname` 칼럼은 "그 당시 표시 이름 스냅샷"으로 남긴다.
- `Score`(전체 최고점)에 `player`(FK, null 허용 → 마이그레이션 후 unique)를 추가한다.
- `PlayLog.anonymous_id`는 그대로 두고 `player`(FK, null)를 추가한다. 이후 `run_id`는 `ScoreRun.id`를 그대로 쓴다.

### 2.4 플레이어 토큰

- 발급: `POST /api/players/` → 서버가 `secret = token_urlsafe(32)`를 만들고 `token_hash = sha256(secret)`만 저장, 응답으로 `{player_id, public_tag, token: "<player_id>.<secret>"}`.
- 보관: 클라이언트 `localStorage["als_player_token"]`. (쿠키 방식은 지금 일반 API가 CORS 자격증명 없이 호출되므로 1차에서는 헤더 방식을 추천. 6장 D3)
- 사용: `Authorization: Player <player_id>.<secret>` 헤더. DRF 커스텀 `Authentication` 클래스로 검증한다.
- 서명 토큰(JWT/HMAC 자체 서명)이 아니라 **DB 조회형 비밀값**을 추천한다. 폐기(ban, 토큰 재발급)가 쉽고 키 교체가 필요 없다. 요청량이 작아 DB 조회 비용은 문제되지 않는다.
- 분실 복구: 1차에서는 없음(브라우저 저장소 삭제 = 새 플레이어). Google 연결 단계에서 복구 경로가 생긴다.
- 다계정 남용 완화: `POST /api/players/` IP당 발급 속도 제한(예: 시간당 20개).

### 2.5 Google 연결 (후속 단계)

- 로그인된 세션에서 `POST /api/players/link/` + 플레이어 토큰 → `Player.user = request.user`.
- 이미 그 `User`에 다른 `Player`가 있으면: (추천) 기존 연결 플레이어를 유지하고, 지금 기기의 토큰을 그 플레이어의 새 토큰으로 교체한다. 두 플레이어의 기록 병합은 하지 않거나, 최고점만 합친다(6장 D4).
- 이벤트 닉네임(`GoogleAccount.event_nickname`)과 일반 `display_name`을 하나로 합칠지는 6장 D6.

---

## 3. 기록 검증

### 3.1 위협 모델

| 공격 | 지금 | 목표 |
|---|---|---|
| 남의 닉네임으로 제출 | 가능 | 불가(토큰 필요) |
| `curl`로 임의 점수 제출 | 가능 | 1단계: 서버 발급 run 없이 불가 + 비현실적 점수 거부. 2단계: 재생 검증으로 위조 점수 거부 |
| 같은 판 여러 번 제출 | 가능 | 불가(run 1회 소비) |
| 클라이언트 메모리 조작(치트 엔진)으로 점수 증가 | 가능 | 1단계: 상한·속도 검사로 일부만 차단. 2단계: 재생 검증으로 차단 |
| 봇이 실제로 플레이(자동 입력) | 가능 | 범위 밖. 이벤트도 막지 않음 |
| 다계정으로 랭킹 도배 | 닉네임 변경으로 가능 | 플레이어 발급 속도 제한, 관리자 ban으로 완화 |

### 3.2 검증 수단 후보

1. **서버 발급 run 토큰 (필수, 1단계)**
   - 게임 시작 시 `POST /api/scores/runs/`(플레이어 토큰 필요) → `ScoreRun(status=issued)` 생성, `run_id` 반환.
   - 제출은 `POST /api/scores/` `{run_id, score, play_seconds, is_clear, client_version}`. 서버는 run이 그 플레이어 것이고 `issued` 상태일 때만 받는다(`select_for_update`로 1회 소비).
   - 효과: 재전송·중복 제출 차단, 판 단위로 점수와 플레이 로그 연결.
2. **시간 정합성 검사 (1단계)**
   - `submitted_at - issued_at`(서버 시각)이 `play_seconds`보다 짧으면 거부(허용 오차 + 일시정지 고려해 "짧은 쪽"만 검사).
   - `play_seconds`는 0 이상이어야 한다. 일반 게임은 클리어(`CLEAR_TIME_SEC` = 15분) 뒤에도 엔드리스(`ENDLESS_START_SEC`)로 이어지므로 고정 최대 시간 대신 아래 run 만료 시간을 상한으로 쓴다.
   - run 만료: 발급 후 N시간(예: 6시간) 지나면 제출 거부.
3. **점수 상한·속도 검사 (1단계)**
   - `score <= f(play_seconds)`. `f`는 난이도 곡선에서 나올 수 있는 최대 처치 점수 + 배지 스킵 점수(`upgradeSystem`의 `skipScore`) + 클리어 1.5배를 넉넉히 덮는 상한. 처음에는 실제 데이터(`ScoreAttempt`, `PlayLog`)의 상위 분위수로 경험적으로 정하고, 설정값으로 둔다(`SCORE_MAX_PER_SECOND`, `SCORE_ABS_MAX`).
   - 위반 시 **거부가 아니라 `flagged`** 로 저장하고 랭킹에서 제외하는 방식을 추천한다(오탐 시 관리자가 복구 가능).
   - 플레이어당 run 발급/제출 속도 제한(예: 분당 6회).
4. **플레이 로그 교차 검사 (1단계, 약함)**
   - 같은 `run_id`의 `PlayLog.final_score`·`kills_total`·`snapshots`와 제출 점수가 크게 어긋나면 `flagged`. 둘 다 클라이언트 값이라 강한 증거는 아니지만 단순 `curl` 위조는 잡힌다.
5. **입력 로그 서버 재생 검증 (2단계)**
   - run 발급 시 서버가 `seed`를 주고, 클라이언트는 그 시드로 결정적 시뮬레이션을 돌리며 틱별 입력(방향키 변화, 선택)을 기록해 제출한다. 서버는 같은 엔진으로 입력을 재생해 점수를 다시 계산하고 일치할 때만 받는다.
   - 이벤트의 실시간 권위 서버와 달리 **판이 끝난 뒤 한 번만** 계산하므로 WebSocket·상시 서버 자원이 필요 없다. 재생은 비동기 작업(큐)으로 돌리고, 결과가 나오기 전까지는 `pending` 상태로 둘 수 있다.
   - 전제 조건: 일반 게임(Phaser `GameScene`)의 로직이 **결정적이고, 프레임레이트와 무관한 고정 틱이며, 서버(Node 또는 Python)에서 실행 가능한 공통 엔진**이어야 한다. 지금 일반 게임은 Phaser 물리·`Math.random`·가변 `dt`에 의존하는 부분이 있어 그대로는 재생할 수 없다. 이벤트용 `EventGameCore`는 `src/core/*`를 공유하지만 일반 게임 전체 규칙을 담고 있지는 않다.
   - → **공통 엔진(`docs/design/common_engine.md`)이 생기면 이 방식이 가능해진다.** 엔진 범위·틱 규칙·입력 포맷은 그 설계가 정하므로 이 문서는 결정하지 않는다(7장 열린 질문).
6. **클라이언트 서명(비밀키를 번들에 넣어 HMAC)**
   - 번들에서 키를 꺼낼 수 있어 실질적 보안 효과가 없다. **채택하지 않음.** run 토큰으로 충분하다.

### 3.3 추천 검증 단계

- 1단계(공통 엔진과 무관하게 바로): 1 + 2 + 3 + 4. 위반은 `rejected`(형식·소유권·중복) 또는 `flagged`(상한·교차 검사).
- 2단계(공통 엔진 이후): 5를 붙이고, 재생 검증을 통과한 기록만 "검증됨" 랭킹에 올린다. 미검증 기록을 랭킹에서 뺄지, 표시만 구분할지는 그때 정한다(6장 D7).

### 3.4 랭킹 조회 변경

- `GET /api/scores/` 응답에 `player_id`(또는 `public_tag`)를 추가하고 `nickname`은 `Player.display_name`(현재 이름)으로 채운다. 기존 클라이언트 호환을 위해 `nickname` 키는 유지한다.
- 중복 제거 키를 `nickname` → `player_id`로 바꾼다. 가능하면 파이썬 루프 대신 DB 집계(Postgres `DISTINCT ON (player_id)` 또는 서브쿼리)로 바꾼다.
- `status in (accepted)`인 시도만 집계하고 `flagged`/`rejected`, `Player.is_banned`는 제외한다.
- 표시 이름은 "제출 당시 이름(`ScoreAttempt.nickname`)"이 아니라 "현재 `display_name`"을 추천한다(닉네임 변경 시 모든 기록이 함께 바뀜). 6장 D8.

---

## 4. 기존 데이터 마이그레이션

### 4.1 원칙

- 기존 테이블과 `nickname` 칼럼은 **지우지 않는다**(최소 한 릴리스 이상 유지). 새 칼럼은 모두 null 허용으로 추가한 뒤 채운다.
- 데이터 이동은 Django 데이터 마이그레이션(`RunPython`, 역방향 함수 포함)으로 하고, 배포 전 운영 DB 백업(Railway 스냅샷 또는 `pg_dump`)을 남긴다.

### 4.2 기존 닉네임 기록 이동

1. `ScoreAttempt`와 `Score`의 **서로 다른 닉네임마다** 레거시 플레이어 1개를 만든다.
   - `Player(is_legacy=True, legacy_nickname=<원래 닉네임>, display_name=<원래 닉네임>, token_hash=<임의값, 아무도 모름>)`.
   - 같은 닉네임이 실제로 여러 사람이었더라도 구분할 근거가 없으므로 1명으로 본다(지금 랭킹이 이미 그렇게 보여 주고 있음).
   - 대소문자만 다른 닉네임은 **별개**로 둔다(지금 동작과 동일).
2. `ScoreAttempt.player`, `Score.player`를 닉네임으로 매칭해 채운다.
3. 레거시 기록은 `ScoreRun`이 없으므로 `run=null`. 랭킹 집계에서 "레거시 기록"으로 계속 보여 줄지 정한다(6장 D9, 추천: 계속 보여 주되 기간 랭킹 특성상 1년이 지나면 자연히 빠짐).
4. `PlayLog`는 닉네임이 없어 레거시 플레이어와 자동 연결할 수 없다. `player=null`로 둔다.

### 4.3 레거시 기록 소유권 회수 (선택)

- 레거시 플레이어의 토큰은 아무도 모르므로, 기존 사용자가 "내 예전 기록"을 가져갈 방법이 필요하면:
  - (추천) 클라이언트가 처음 새 플레이어를 발급받을 때 `localStorage`에 남아 있는 예전 닉네임(`A_lonely_green_slime_nickname`)을 함께 보내면, 서버가 **같은 닉네임의 레거시 플레이어가 아직 미회수일 때 한 번만** 새 플레이어와 병합한다. 단, 이 신호도 위조 가능하므로 이것은 "편의 기능"이고 사칭을 완전히 막지 못한다. 상위권 닉네임(예: 30일 랭킹 상위 100위 안)은 자동 회수를 막고 관리자 수동 처리로 돌리는 것을 추천한다.
  - 또는 회수 기능 없이 레거시는 레거시로 남긴다(가장 단순, 사칭 위험 없음).
  - 6장 D10.

### 4.4 롤백

- 코드 롤백: 각 단계는 기능 플래그(`SCORES_REQUIRE_PLAYER`, `SCORES_REQUIRE_RUN`, `SCORES_LEADERBOARD_BY_PLAYER`)로 켜고 끈다. 플래그를 끄면 이전 동작(닉네임 기준 제출·집계)으로 돌아간다.
  - 이를 위해 전환 기간에는 새 경로로 들어온 제출도 `ScoreAttempt.nickname`·`Score.nickname`을 **계속 채운다**(이중 기록). 그래야 플래그를 꺼도 닉네임 기준 랭킹이 최신 기록을 포함한다.
- 스키마 롤백: 새 칼럼은 null 허용이고 기존 칼럼을 건드리지 않으므로 `migrate scores <이전 번호>`로 되돌릴 수 있다. 데이터 마이그레이션의 역방향 함수는 `player` FK를 null로 되돌리고 `is_legacy=True` 플레이어를 지운다.
- 최종 정리(기존 `nickname` 기준 코드 제거, `Score.player` unique 제약, `nickname` 칼럼 이름을 `display_name_snapshot` 등으로 변경)는 **충분히 안정된 뒤 별도 PR**로 하고, 그 PR부터는 스키마 롤백이 불가함을 명시한다.

---

## 5. 단계별 구현 계획

각 단계는 PR 하나 크기다. 앞 단계가 머지된 뒤 다음 단계를 시작한다. 모든 PR은 CI(`npm test`, `npm run test:assets`, event-server 테스트, `python manage.py check`, `python manage.py test`)를 통과해야 한다.

### PR 1. 점수 API 현재 동작 테스트 고정

- 범위: 코드 동작 변경 없음. `backend/scores/tests.py` 신설.
- 파일: `backend/scores/tests.py`
- 내용: POST 생성/갱신/유지, `PlayerN` 자동 이름, 닉네임 길이 검증(한글 20/기타 32), GET 기간 필터·`limit` 상한·닉네임 중복 제거를 테스트로 고정.
- 완료 조건: 테스트가 현재 코드로 통과. 이후 PR들의 회귀 기준이 됨.

### PR 2. `Player` 모델과 발급 API, 인증 클래스

- 범위: 새 앱 `backend/players`, 새 엔드포인트만 추가. 기존 점수 API는 그대로.
- 파일: `backend/players/{models,views,urls,authentication,admin,tests}.py`, `backend/players/migrations/0001_initial.py`, `backend/config/settings.py`(`INSTALLED_APPS`), `backend/config/urls.py`(`api/players/`).
- 내용: 2.3의 `Player`, `POST /api/players/`(발급), `GET /api/players/me/`, `PATCH /api/players/me/`(`display_name` 변경, 기존 `_validate_nickname` 규칙 재사용 + NFKC 정규화), `PlayerTokenAuthentication`. IP당 발급 속도 제한(DRF `ScopedRateThrottle` 또는 캐시 기반).
- 테스트: 발급 시 원문 토큰 미저장(`token_hash`만), 잘못된/폐기된 토큰 401, `is_banned` 403, 표시 이름 검증, 발급 속도 제한.
- 완료 조건: 기존 테스트 전부 통과, 새 API가 단독으로 동작.

### PR 3. `ScoreRun` 발급과 점수 제출에 플레이어 연결 (플래그 뒤)

- 범위: 백엔드만. 플래그 기본값은 꺼짐.
- 파일: `backend/scores/models.py`, `backend/scores/migrations/0005_*.py`, `backend/scores/views.py`, `backend/scores/urls.py`, `backend/scores/validation.py`(신설), `backend/scores/tests.py`, `backend/config/settings.py`(플래그·상한 설정).
- 내용:
  - `ScoreRun` 모델, `ScoreAttempt.player/run/status`, `Score.player` 칼럼(null 허용).
  - `POST /api/scores/runs/`(플레이어 인증 필요).
  - `POST /api/scores/`: 플레이어 토큰 + `run_id`가 있으면 새 경로(소유권·1회 소비·시간 정합성·상한·속도 검사 → `accepted`/`rejected`/`flagged`), 없으면 플래그 `SCORES_REQUIRE_RUN`이 꺼져 있을 때만 기존 경로. 새 경로도 `nickname` 칼럼을 `display_name`으로 채운다(이중 기록).
  - 응답 형식(`nickname`, `score`, `status`)은 유지하고 `player_id`, `run_status`를 추가.
- 테스트: 남의 run 제출 거부, 같은 run 두 번 제출 거부, 만료 run 거부, `play_seconds`가 서버 경과 시간보다 길면 거부, 상한 초과 `flagged`, 플래그 off 시 기존 테스트 그대로 통과.
- 완료 조건: 플래그 off 상태에서 PR 1 테스트 전부 통과.

### PR 4. 프론트엔드: 플레이어 토큰·run 발급·제출 연결

- 범위: 프론트엔드만. 백엔드 플래그는 아직 꺼짐(구 클라이언트 호환).
- 파일: `src/api/scoreApi.js`, `src/scenes/GameScene.js`(시작 시 run 발급, `playLogRunId`를 서버 `run_id`로), `src/ui/overlayUi.js`(제출 시 `run_id` 전달), `src/ui/nicknameOverlay.js`(닉네임 확정 시 `PATCH /api/players/me/`), `tests/frontend/scoreApi.test.js`(신설).
- 내용: 토큰 없으면 발급 후 `localStorage["als_player_token"]` 저장. run 발급 실패(오프라인 등) 시 게임은 그대로 시작하고, 제출 단계에서 "기록 저장 불가"를 표시. `submitPlayLog`에도 `run_id`(서버 발급값)를 사용.
- 테스트: `fakes.js` 패턴으로 fetch를 가짜로 바꿔 토큰 재사용, 401 시 재발급 1회, run 발급 실패 시 제출 생략 동작 검증.
- 완료 조건: `npm test` 통과, 로컬 dev-stack에서 한 판 플레이 → `ScoreRun accepted` 확인.

### PR 5. 레거시 데이터 마이그레이션

- 범위: 데이터 마이그레이션만.
- 파일: `backend/scores/migrations/0006_backfill_legacy_players.py`(또는 `players` 앱 쪽), `backend/scores/tests.py`(마이그레이션 테스트: `MigrationExecutor`로 전/후 상태 검증).
- 내용: 4.2의 절차. 역방향 함수 포함. 대량 데이터 대비 `iterator()`·배치 `bulk_create`/`bulk_update`.
- 테스트: 닉네임 N개 → 레거시 플레이어 N개, 모든 `ScoreAttempt`/`Score`에 `player` 채워짐, 역방향 후 원상 복구.
- 완료 조건: 운영 DB 사본(또는 스테이징, `docs/railway_staging.md`)에서 실행 시간·결과 확인.

### PR 6. 랭킹 조회를 `player_id` 기준으로 전환 (플래그)

- 파일: `backend/scores/views.py`, `backend/scores/tests.py`, `src/ui/leaderboardOverlay.js`, `src/ui/overlayUi.js`(같은 닉네임 구분자 표시, 내 기록 강조).
- 내용: 3.4. `SCORES_LEADERBOARD_BY_PLAYER` 플래그. `accepted` + 레거시만 집계, `flagged`·ban 제외.
- 테스트: 같은 닉네임 두 플레이어가 각각 표시됨, 한 플레이어 여러 닉네임 기록이 1줄로 합쳐짐, flagged 제외, 플래그 off 시 기존 동작.
- 완료 조건: 스테이징에서 플래그 on 후 랭킹 확인.

### PR 7. 강제 전환과 운영 도구

- 파일: `backend/config/settings.py`(플래그 기본값 on), `backend/scores/admin.py`, `backend/players/admin.py`, `docs/` 운영 문서.
- 내용: `SCORES_REQUIRE_PLAYER`/`SCORES_REQUIRE_RUN` on(토큰·run 없는 제출 거부). 관리자 화면에서 `flagged` 검토·승인/거부, 플레이어 ban, 레거시 회수 수동 처리.
- 테스트: 토큰 없는 제출 401, run 없는 제출 400, admin 액션 동작.
- 완료 조건: 구 클라이언트 캐시가 빠질 시간(배포 후 며칠)을 둔 뒤 머지.

### PR 8 (선택). 레거시 기록 회수

- 4.3의 오너 결정(D10)에 따라 구현하거나 생략.

### PR 9 (선택). Google 계정 연결

- 2.5. `backend/players/views.py`(`link`), `backend/accounts` 연동, 프론트 설정 화면 버튼. 결정 D4·D6 필요.

### PR 10 이후 (공통 엔진 의존). 입력 로그 재생 검증

- 공통 엔진 설계가 확정된 뒤 별도 설계 보강을 거쳐 진행한다. 예상 범위: run 발급 시 `seed` 부여, 클라이언트 입력 로그 기록·압축 제출, 서버 재생 작업(Node 워커로 할지 Django에서 할지), `ScoreRun.status=pending/verified`. 7장 열린 질문 참고.

---

## 6. 위험과 오너가 정할 선택지

### 6.1 위험

| 위험 | 영향 | 완화 |
|---|---|---|
| 브라우저 저장소 삭제/시크릿 모드로 기록을 잃음 | 사용자 불만 | 안내 문구, Google 연결(PR 9)로 복구 경로 제공 |
| 다계정 도배 | 랭킹 품질 | 발급 속도 제한, ban, 필요 시 Google 연결 사용자만 상위 N위 노출 |
| 상한 검사 오탐 | 정상 고득점이 랭킹에서 빠짐 | 거부 대신 `flagged` + 관리자 검토, 상한은 설정값으로 조정 |
| 구 클라이언트(캐시된 번들)가 새 API를 모름 | 강제 전환 시 제출 실패 | PR 3~6 동안 구 경로 유지, PR 7은 유예 후 머지 |
| run 발급 API 장애 시 기록 불가 | 일시적 랭킹 공백 | 게임은 계속 가능, 실패 표시. 상태 모니터링 |
| 레거시 회수 기능 악용(남의 예전 닉네임 가져가기) | 사칭 | 상위권 자동 회수 금지, 1회만, 관리자 수동 처리 |
| 개인정보 범위 확대 | 정책 | 익명 플레이어는 개인정보 없음. Google 연결 시 이메일은 이벤트와 같은 기준으로만 보관 |

### 6.2 결정 항목

| ID | 질문 | 선택지 | 추천 |
|---|---|---|---|
| D1 | 식별 방식 | A/B/C/D (2.1) | **D**: B 먼저, Google 연결은 후속 |
| D2 | 닉네임 유일성 | 강제 안 함 + 구분자 표시 / 정규화 기준 유니크 | **강제 안 함 + 같은 이름일 때 `#tag` 표시** |
| D3 | 토큰 전달 방식 | `Authorization` 헤더 + localStorage / HttpOnly 쿠키 | **헤더**(현재 CORS 구성 그대로, CSRF 불필요). 쿠키는 XSS 내성이 높지만 CORS 자격증명·CSRF 처리 필요 |
| D4 | Google 연결 시 기존 플레이어가 있으면 | 기존 유지 / 최고점 병합 / 전체 병합 | **기존 유지 + 최고점만 병합** |
| D5 | `Player` 위치 | 새 앱 `players` / `scores` 안 | **새 앱**(이벤트·플레이로그도 참조) |
| D6 | 이벤트 닉네임과 일반 닉네임 통합 | 통합 / 분리 유지 | **분리 유지**(이벤트 닉네임은 잠금, 일반은 변경 가능). 연결 시 이벤트 닉네임을 기본값으로 제안만 |
| D7 | 재생 검증 도입 후 미검증 기록 | 랭킹에서 제외 / 표시만 구분 | 그때 결정. 잠정 추천: **제외** |
| D8 | 랭킹 표시 이름 | 현재 `display_name` / 제출 당시 이름 | **현재 이름** |
| D9 | 레거시 기록 랭킹 노출 | 계속 노출 / 즉시 숨김 | **계속 노출**(1년 기간 랭킹에서 자연 소멸) |
| D10 | 레거시 기록 회수 | 자동(제한적) / 관리자 수동만 / 없음 | **상위권 제외 자동 1회 + 나머지는 관리자 수동** |
| D11 | 상한 위반 처리 | 즉시 거부 / `flagged` 후 검토 | **`flagged`** |

---

## 7. 열린 질문 (공통 엔진 설계와 겹치는 부분)

아래는 `docs/design/common_engine.md`의 결정에 따라 달라지므로 이 문서에서 정하지 않는다.

1. 일반 게임 전체 규칙(배지, 보스, 아이템, 업그레이드 선택 포함)이 공통 엔진으로 옮겨져 **결정적·고정 틱**으로 실행되는가? 그렇지 않으면 서버 재생 검증은 불가능하고 1단계 검사까지만 가능하다.
2. 공통 엔진이 일반 게임에서도 이벤트처럼 **실시간 권위 서버** 방식으로 돌아갈 것인가, 아니면 **사후 재생** 방식인가? 비용(WebSocket·서버 CPU)과 오프라인/지연 허용 정도가 다르다.
3. 입력 로그 포맷(틱 번호 + 키 상태 변화, 선택 이벤트, 일시정지)과 최대 크기. 15분 이상 플레이 시 압축 필요 여부.
4. 재생 실행 위치: event-server와 같은 Node 런타임(공통 엔진이 JS면 자연스러움) / Django(Python 포팅 필요). 재생 작업 큐를 Redis로 둘지.
5. 엔진 버전 관리: 클라이언트 버전과 서버 재생 엔진 버전이 다를 때 처리(`ScoreRun.client_version`으로 해당 버전 엔진을 고르거나, 구버전 기록은 미검증 처리).
6. 시드 공개 시점: run 발급 시 시드를 미리 주면 클라이언트가 미래 스폰을 미리 계산할 수 있다. 일반 게임에서 이를 허용할지(랭킹 공정성 vs 구현 단순성).
7. 이벤트 `EventRun`과 일반 `ScoreRun`을 하나의 "run" 개념으로 합칠지. 이 문서는 합치지 않는 것을 전제로 하지만, 공통 엔진이 두 모드를 통합한다면 다시 검토한다.
