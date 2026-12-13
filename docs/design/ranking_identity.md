# 랭킹 사용자 식별자 전환과 기록 검증 설계

상태: 초안 2차 (설계만, 코드 변경 없음. 1차 교차 리뷰 반영)
대상: 일반 게임 랭킹(`backend/scores`), 플레이 로그(`backend/playlogs`), 이벤트 랭킹(`backend/events`, `event-server`)
관련 문서: `docs/playlogs.md`, `docs/event_operations.md`, `docs/design/common_engine.md`(다른 작업에서 작성 예정)

## 0. 요약

- 지금 일반 랭킹은 **닉네임 문자열이 곧 사용자**다. 누구나 아무 닉네임으로 아무 점수나 `POST /api/scores/`에 보낼 수 있고, 서버는 그 값을 형식 변환만 하고 저장한다.
- 이벤트 랭킹은 이미 **Django `User`(Google 계정에 1:1로 연결)가 사용자**이고, 점수는 **event-server가 입력만 받아 직접 계산**한다.
- 추천안:
  1. 일반 랭킹에 **서버가 발급하는 익명 플레이어(`Player`)** 를 도입한다. 자격 증명은 서명 토큰이 아니라 **DB에서 해시를 대조하는 불투명(opaque) 비밀값**이며, 기기별로 따로 발급·폐기한다. 브라우저에는 `Secure; HttpOnly` 쿠키로 둔다(이벤트 API와 같은 쿠키 + CSRF 방식).
  2. 닉네임은 `Player.display_name`(표시용)으로만 쓰고, 항상 **고정 공개 태그**(`#7Q3K`)와 함께 보여 준다.
  3. 1단계 검증은 **소유·중복·형식·이상치 확인**이다. 서버 발급 run을 한 트랜잭션에서 한 번만 소비하고, 시간·점수 상한·플레이 로그 정합성을 검사한다. 이것은 "실제로 플레이했다"는 증명이 아니다. 실제 플레이 검증(입력 재생)은 공통 엔진 설계에 달려 있어 열린 질문으로 남긴다.
  4. 기존 닉네임 기록은 닉네임별 "레거시 플레이어"로 옮기되 **누구에게도 자동으로 넘겨주지 않는다**. 레거시 기록은 출처를 구분해 표시한다.
  5. 쓰기가 재개된 뒤의 운영 롤백은 **코드·플래그 전환**으로 한다. 물리적 역마이그레이션은 신규 쓰기 전에만 허용한다.
  6. Google 연결은 정상 랭킹 전환의 선행 조건이 아닌 후속 선택 기능이고, 권한 계약(6.3)을 먼저 확정한다.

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
| `Score` | `nickname`(32), `score`(정수), `created_at`, `last_played_at` | 닉네임당 전체 최고점 1행이 **의도**지만 **DB 유니크 제약은 없다**. 코드에서 `filter(...).first()`로만 처리하므로 동시 요청이나 과거 데이터로 같은 닉네임 행이 여러 개 있을 수 있다. `ScoreAttempt`(0003)보다 먼저 생긴 테이블이라 시도 기록이 없는 오래된 최고점도 들어 있다 |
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
- 표시 이름 규칙(PR 2에서 구현): NFKC 정규화 → 제어 문자(Cc/Cf, 양방향 제어 문자 포함) 제거 → 연속 공백 1칸으로 축약 → 양끝 공백 제거 → 기존 길이 규칙(한글 포함 2~20, 그 외 2~32). 정규화 결과 길이로 검사한다. 시각적으로 비슷한 문자(confusables)는 정규화로 막을 수 없으므로 태그 상시 표시와 신고·관리자 조치로 대응한다. 빈 이름으로 발급하면 기본 표시 이름은 `Player #<tag>` 형태로 만든다(전역 번호 없음, `PlayerN` 경쟁 조건 제거).

### 2.3 데이터 모델 (제안)

새 앱 `backend/players`:

```text
Player
  id                UUID PK
  public_tag        char(4~6), unique, 발급 후 변경 불가 (충돌 시 재생성 재시도, 최대 N회)
  display_name      char(32)
  display_name_norm char(64), index   # casefold 결과는 길어질 수 있어 여유를 둠
  user              FK(User, null)    # Google 연결 시. 계정당 1개는 부분 유니크 제약으로 보장(6.3)
  is_legacy         bool              # 마이그레이션으로 만든 레거시 플레이어
  legacy_nickname   char(32, null)
  legacy_batch      char(32, null)    # 레거시를 만든 마이그레이션 식별자(역함수 범위 한정용)
  is_banned         bool
  created_at, last_seen_at

PlayerCredential                      # 기기(브라우저)별 자격 증명
  id                UUID PK
  player            FK(Player)
  secret_hash       char(64), unique  # SHA-256(고엔트로피 비밀값). 원문은 저장하지 않음
  created_at, last_used_at
  expires_at                          # 미사용 만료(예: 마지막 사용 후 180일)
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
  reason_code       char(32) blank    # flagged/rejected 사유 코드
  request_digest    char(64) blank    # 제출 본문 정규화 해시(멱등 재요청 판별)
  client_version    char(32)
  seed              char(64) blank    # 재생 검증 단계용(7장)

ScoreAttempt (기존 테이블에 칼럼 추가)
  player            FK(Player, null)
  run               OneToOne(ScoreRun, null)   # DB에서 run당 시도 1개 보장
  source            legacy | run               # legacy = 기존 데이터 또는 무인증 호환 경로
  status            accepted | flagged | rejected(저장하지 않음, 아래 참고)
  nickname          (기존) 제출 당시 표시 이름 스냅샷

Score (기존 테이블에 칼럼 추가)
  player            FK(Player, null)
  # 부분 유니크: UniqueConstraint(fields=["player"], condition=Q(player__isnull=False))
```

- 판정 상태의 원천은 `ScoreRun.status`다. `ScoreAttempt.status`는 랭킹 쿼리를 단순하게 하려고 같은 트랜잭션에서 함께 쓰는 사본이며, 관리자 승인/거부도 둘을 한 트랜잭션에서 바꾼다.
- `rejected`(형식 오류·권한·만료·중복)는 `ScoreAttempt`를 만들지 않고 `ScoreRun.status/reason_code`만 남긴다. run이 없는 형식 오류는 400만 돌려주고 저장하지 않는다.
- `PlayLog`에 `player`(FK, null)와 `run`(OneToOne `ScoreRun`, null)을 추가한다(3.4).

### 2.4 자격 증명 전달과 수명

D3의 추천은 **쿠키**다.

- 발급: `POST /api/players/` → 서버가 `secret = token_urlsafe(32)`를 만들고 `secret_hash`만 저장. 응답은 `Set-Cookie: als_player=<credential_id>.<secret>; Secure; HttpOnly; SameSite=Lax; Path=/api/; Max-Age=...`와 본문 `{player_id, public_tag, display_name}`. 원문 비밀값은 본문에 넣지 않는다.
- 근거: 이벤트 API가 이미 `credentials: "include"` + `X-CSRFToken`(`csrftoken` 쿠키)로 같은 사이트 쿠키를 쓰고 있다(`src/api/eventApi.js`). 같은 방식을 일반 API에 적용하면 같은 출처 스크립트(XSS)가 비밀값 원문을 읽을 수 없다.
- 필요한 설정: 일반 점수 API 호출에 `credentials: "include"`와 CSRF 헤더 추가, `CORS_ALLOWED_ORIGINS`/`CSRF_TRUSTED_ORIGINS`에 운영 출처만 허용, 응답에 `Cache-Control: no-store`. 상태 변경 요청은 CSRF 검사를 반드시 거친다.
- 제약: Vercel 프리뷰(`*.vercel.app`)처럼 API와 다른 사이트에서 열린 페이지는 `SameSite=Lax` 쿠키를 보내지 못한다. 프리뷰에서는 랭킹 제출을 끄거나 스테이징 API·도메인을 따로 둔다(오너 확인 필요, D3).
- 헤더 방식을 택할 경우(대안): `Authorization: Player <credential_id>.<secret>`, localStorage 보관. 이때는 XSS로 원문이 유출될 수 있음을 받아들이고, 아래 수명·폐기 규칙을 같게 적용하며 서버 로그·에러 리포트에서 헤더를 마스킹한다.
- 공통 규칙:
  - 해시 비교는 `hmac.compare_digest`로 한다. TLS 전용. 쿠키는 `Secure`로 내리고, 운영에서 `DJANGO_SECURE_SSL_REDIRECT=1`(현재 환경 변수로 선택, 기본 꺼짐)과 HSTS 설정 여부를 확인한다.
  - 미사용 만료(`expires_at`)와 관리자 강제 폐기(`revoked_at`), 기기별 폐기. 회전은 1차에서 하지 않는다(필요하면 사용 시 `last_used_at`만 갱신).
  - DRF 인증 클래스 `PlayerCredentialAuthentication`은 `authenticate_header()`를 구현해 자격 증명 오류를 **401**로 돌려준다. 점수 관련 뷰에만 적용하고, 기존 이벤트/계정 뷰의 인증 순서는 바꾸지 않는다.
  - 오류 본문 계약: 401 `{"code": "credential_invalid" | "credential_missing" | "credential_expired"}`, 403 `{"code": "player_banned"}`, 429 `{"code": "throttled"}` + `Retry-After`.
- 클라이언트 재발급 규칙:
  - 401 `credential_missing`/`credential_expired`/`credential_invalid`일 때만 새 Player를 한 번 발급한다. 403·429·5xx·네트워크 오류에서는 **재발급하지 않는다**(재발급하면 기록이 갈라지고 ban 회피가 된다).
  - 여러 탭이 동시에 처음 열려도 Player가 하나만 생기도록 발급 요청을 탭 간 단일화한다(`navigator.locks`가 있으면 사용, 없으면 발급 직후 서버 쿠키를 다시 읽어 승자를 따름). 쿠키 방식에서는 서버가 이미 유효한 쿠키가 붙은 발급 요청에 기존 Player를 돌려주는 것으로 대부분 해결된다.
  - 진행 중 run이 있는 상태에서 401이 나면 그 run은 제출하지 않고 "기록 저장 불가"를 표시한다. 새 Player로 옛 run을 제출하지 않는다(run 소유권은 바뀌지 않는다).

### 2.5 다계정과 남용 제한

- 자격 증명은 남의 Player에 쓰는 것을 막을 뿐 다계정은 막지 못한다. IP 제한도 사람당 1개를 보장하지 못하고, 학교·회사 같은 공유 IP(NAT)에서는 정상 사용자를 막을 수 있다. 그래서 낮은 수준의 속도 제한만 두고, 랭킹 품질은 ban·flag 검토로 관리한다.
- 역할별 제한(예시, 설정값): Player 발급 IP당 시간당 20, run 발급 Player당 분당 6, 점수 제출 Player당 분당 6, 로그 제출은 점수 제출과 합쳐지므로(3.4) 별도 없음.
- DRF 스로틀은 동시 요청에서 근사치이고, 여러 gunicorn 워커가 같은 카운터를 보려면 **공유 캐시**(이미 있는 Redis `EVENT_REDIS_URL` 재사용 또는 별도 DB)가 필요하다. Railway 프록시 뒤에서 실제 클라이언트 IP를 얻도록 `NUM_PROXIES`를 맞춘다.
- IP 기반 카운터는 캐시 TTL로만 보관하고 DB에 IP를 저장하지 않는다(D13).

### 2.6 Google 연결 (후속, 6.3의 계약 확정 후)

- 기본 동작: 연결은 "이 Player를 이 계정의 대표 Player로 지정"이다. **기록 병합은 하지 않는다**(D4).
- 이미 대표 Player가 있는 계정으로 다른 기기의 Player를 연결하려 하면, 그 기기에 계정의 대표 Player 자격 증명을 **새로 발급**한다(기존 기기들의 자격 증명은 그대로 유지). 그 기기의 원래 익명 Player는 연결하지 않고 남긴다.
- 상세 계약은 6.3.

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

`POST /api/scores/runs/` (자격 증명 필요) → `ScoreRun(status=issued, expires_at=issued_at+6h)` 생성, `{run_id, expires_at}` 반환.

`POST /api/scores/` 새 경로 본문:

```json
{
  "run_id": "uuid",
  "score": 1234, "base_score": 823, "is_clear": true,
  "play_seconds": 912.34, "client_version": "2026.12.1",
  "playlog": { "kills_total": 0, "contact_hits": 0, "...": "...", "snapshots": [] }
}
```

처리(전부 하나의 `transaction.atomic()` 안):

1. 입력 형식 검사(3.3). 실패 → 400, 저장 없음.
2. **조건부 UPDATE로 run 소비**: `ScoreRun.objects.filter(id=run_id, player=request.player, status="issued", expires_at__gt=now).update(status=<판정>, decided_at=now, request_digest=..., reason_code=...)`.
   - 판정(accepted/flagged)은 UPDATE 전에 계산한다(3.3~3.4). 판정에 쓰는 값은 요청 본문과 run 행뿐이라 계산 중 경합이 없다.
   - 영향받은 행이 1이면 계속 진행. 0이면 run을 다시 읽어서:
     - 없거나 다른 Player 소유 → 404 `run_not_found`(존재 여부를 노출하지 않음).
     - 이미 결정됐고 `request_digest`가 같음 → **이전 결과를 그대로 200으로 반환**(응답 유실 후 재시도 대응).
     - 이미 결정됐고 digest가 다름 → 409 `run_already_submitted`.
     - 만료 → `status=rejected, reason_code=expired`로 바꾸고 410.
   - 조건부 UPDATE는 SQLite에서도 원자적이다. `select_for_update()`는 SQLite에서 아무 효과가 없으므로 이 설계는 행 잠금에 의존하지 않는다.
3. `ScoreAttempt` 생성(`run` OneToOne 유니크라 같은 run의 두 번째 시도는 DB에서 실패), `PlayLog` 생성(3.4).
4. 최고점 반영(`accepted`일 때만): `Score.objects.get_or_create(player=...)`(부분 유니크 제약이 동시 생성을 막고, 충돌 시 `IntegrityError`를 잡아 다시 읽음) → `Score.objects.filter(player=..., score__lt=new).update(score=new, last_played_at=now)` 조건부 UPDATE. 서로 다른 run이 같은 Player 최고점을 동시에 갱신해도 큰 값이 남는다.
5. 중간 어디서든 예외가 나면 트랜잭션 전체가 롤백되어 run은 `issued`로 남는다. 클라이언트는 같은 본문으로 재시도할 수 있다.

응답: `{player_id, public_tag, display_name, score, status: created|updated|kept, run_status: accepted|flagged}`. 기존 `nickname` 키도 `display_name`으로 채워 유지한다.

- 동시성 테스트는 PostgreSQL에서만 의미가 있으므로 PR 3a에서 CI Django 잡에 PostgreSQL 서비스 매트릭스를 추가한다(동일 run 병렬 제출, 같은 Player 다른 run 병렬 제출, 저장 중 예외 후 재시도).

### 3.3 입력·시간·점수 검사

입력 규칙:

- `score`, `base_score`: 정수(JSON number, 소수부 없음), 0 이상, DB 정수 범위(2^31-1) 이하. 문자열·bool·NaN·Infinity는 400. 지금처럼 0으로 바꿔 저장하지 않는다.
- `play_seconds`: 유한 실수, 0 이상, 초 단위, 소수 둘째 자리까지 의미 있음.
- `is_clear`: JSON bool만 허용.
- `client_version`: 허용 목록 또는 최소 버전 이상. 미달이면 400 `client_outdated`.

정합성 규칙(상수는 설정값):

- 클리어: `is_clear`이면 `play_seconds >= CLEAR_TIME_SEC - 1` 이고 `score == round(base_score * 1.5)`. 아니면 `score == base_score`. 위반 → `rejected`(`clear_mismatch`).
- 시간: `play_seconds <= (now - issued_at) + 5초`. 게임 타이머는 일시정지·업그레이드 선택 시간을 빼므로 실제 경과보다 짧거나 같아야 한다. 위반 → `rejected`(`time_exceeds_wall_clock`).
- 만료: run은 발급 후 6시간. 엔드리스로 계속 진행할 수 있어 고정 최대 플레이 시간 대신 만료를 상한으로 쓴다.
- 점수 상한: `base_score <= SCORE_BASE_ALLOWANCE + SCORE_MAX_PER_SECOND * play_seconds`. 초반 고정 여유(`SCORE_BASE_ALLOWANCE`)는 배지 스킵 점수(`upgradeSystem`의 `skipScore`)처럼 시간과 무관하게 들어오는 점수를 덮고, 초당 상한은 엔드리스 구간의 최대 처치 속도까지 포함해야 한다.
  - 보정 표본: 기존 일반 랭킹 값은 검증되지 않았으므로 쓰지 않는다. 대신 (1) event-server가 계산한 `EventRun` 점수(같은 `src/core` 규칙이지만 일반 게임과 규칙 차이가 있을 수 있음을 확인), (2) 개발자가 직접 플레이한 정상 표본, (3) 공통 엔진이 생기면 시뮬레이션 상한을 쓴다.
  - 위반 → `flagged`(`score_above_cap`). 오탐 가능성이 있어 거부하지 않는다.
- `flagged` 처리: 랭킹에서 제외, 최고점에 반영하지 않음. 관리자가 승인하면 같은 트랜잭션에서 run·attempt를 `accepted`로 바꾸고 원래 `played_at`을 유지한 채 최고점을 재계산한다. 거부하면 `rejected`로 바꾸고 attempt를 지운다(사유는 run에 남음). 검토 기한·근거 보존은 D11.
- 클라이언트 표시: 응답 `run_status=flagged`면 "기록이 검토 대기 중"을 보여 준다(지금 UI는 `status`만 본다).

### 3.4 플레이 로그 정합성 검사

**점수와 플레이 로그를 한 요청으로 저장**하는 것을 추천한다(3.2 본문의 `playlog`). 순서·누락 문제가 사라지고, 같은 트랜잭션에서 저장되므로 로그가 점수와 따로 바뀔 수 없다.

- 소유권: 로그는 run의 Player 것만 저장된다. `PlayLog.run` OneToOne으로 1 run 1 로그.
- 불변성: run이 결정된 뒤 같은 run의 로그 갱신 요청은 거부한다. 새 경로 로그는 `update_or_create`를 쓰지 않는다.
- 대조 규칙:
  - `play_seconds` 차이 ≤ 0.01(같은 값을 두 번 보내는 구조라 사실상 일치해야 함). 서버는 로그의 `play_seconds`를 점수 본문 값으로 저장한다.
  - `is_clear`, `final_score`는 점수 본문과 같아야 한다(한 요청이므로 서버가 채움).
  - `len(snapshots) == floor(play_seconds / 60)` (±1 허용, 최대 120개 잘림 고려). 60초 미만이면 0개.
  - 마지막 스냅샷의 `kills` ≤ `kills_total`, 스냅샷의 `t_sec`가 증가 순서.
  - 위반 → `flagged`(`playlog_mismatch`).
- 로그 누락: 새 경로에서 `playlog`가 없으면 `flagged`(`playlog_missing`)로 저장한다(D12에서 거부로 바꿀 수 있음).
- 구 경로 호환: `POST /api/playlogs/`는 구 클라이언트용으로 유지하되 새 경로 run과 결합하지 않는다(`run` null, `player` null). 새 클라이언트는 이 엔드포인트를 쓰지 않는다.
- 이 대조는 **클라이언트가 보낸 두 값 사이의 정합성 신호**일 뿐이다.

### 3.5 랭킹 조회 변경

- 새 모드(`SCORES_LEADERBOARD_BY_PLAYER=on`) 집계 대상: `source=run AND status=accepted AND player.is_banned=false` + `source=legacy AND player.is_legacy=true`(백필된 레거시, D9). `source=legacy AND player IS NULL`(백필 안 된 무인증 행)은 **포함하지 않는다**. 그래서 플래그를 켜기 전에 호환 쓰기 종료와 최종 백필이 끝나야 한다(4.3).
- 중복 제거 키는 `player_id`. 정렬은 현재와 같이 `-score, -played_at`(같은 점수면 최근 기록 우선)이고 마지막 tie-breaker로 `id`를 추가해 결과를 안정화한다. Player별 최고 행을 고른 뒤 전역 정렬하고 LIMIT을 건다.
- 구현은 PostgreSQL `DISTINCT ON`에 의존하지 않고 SQLite에서도 도는 서브쿼리/윈도 함수(`Window(RowNumber())`, SQLite 3.25+)로 한다.
- 응답 `[{player_id, public_tag, nickname(=현재 display_name), score, play_seconds, is_legacy}]`. 프론트는 `public_tag`를 항상 표시하고, 레거시 행에는 "이전 기록" 표시를 붙이며, 내 기록 강조는 `player_id`로 한다.
- 플래그를 끈 모드(호환 모드)도 새 코드에서는 `status=accepted` 또는 `status` 없는 레거시 행만 집계한다. 단, 닉네임 기준이라 동명 Player가 다시 합쳐진다. 이것은 롤백 시 감수하는 품질 저하다(4.4).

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
| `scores.0005_player_run` | `ScoreRun`, `ScoreAttempt.player/run/source/status`, `Score.player` + 부분 유니크 | `scores.0004`, `players.0001` |
| `playlogs.0003_player_run` | `PlayLog.player/run` | `playlogs.0002`, `players.0001`, `scores.0005` |
| `scores.0006_backfill_legacy_players` | 데이터 이동(4.3) | `scores.0005`, `players.0001` |

데이터 마이그레이션은 역사 모델(`apps.get_model`)만 쓰고 현재 모델 코드를 import하지 않는다.

### 4.3 백필과 전환 순서

1. **PR 3a 배포 시점부터 쓰기를 구분한다.**
   - 인증 새 경로: `source=run`, `player`·`run` 채움.
   - 무인증 호환 경로(구 클라이언트): `source=legacy`, `player=null`, `status=accepted`. 호환 경로의 `Score` 조회는 `player__isnull=True` 행으로만 한정해, 같은 표시 이름을 쓰는 새 경로 Player의 최고점 행을 건드리지 않게 한다.
   - 새 경로도 `ScoreAttempt.nickname`에 표시 이름 스냅샷을 채운다(호환 모드 랭킹과 신고 대응용). `Score.nickname`도 채우지만 호환 경로는 위 조건 때문에 이 행을 읽지 않는다.
2. **1차 백필**(`scores.0006`, 운영 배포 시 자동 실행): `source=legacy AND player IS NULL`인 `ScoreAttempt`와 `player IS NULL`인 `Score`를 닉네임별로 묶어 레거시 Player를 만들고 연결한다.
   - 닉네임 하나당 레거시 Player 하나(`is_legacy=True`, `legacy_nickname`, `display_name`=원래 닉네임, `legacy_batch="0006"`, 자격 증명 없음). 이미 같은 `legacy_nickname`의 레거시 Player가 있으면 재사용한다(재실행 가능).
   - 대소문자만 다른 닉네임은 별개로 둔다(현재 동작과 동일).
   - 같은 닉네임의 `Score` 행이 여러 개면: 대표 행(최고 `score`, 같으면 최근 `last_played_at`, 같으면 작은 `id`)에만 `player`를 채우고, 나머지는 그대로(`player=null`) 보존한다. 새 코드는 `player=null`인 `Score`를 읽지 않는다. 마이그레이션 출력에 중복 개수를 남긴다.
   - 배치 처리(예: 1,000행 단위 `bulk_update`), `player IS NULL` 조건이라 중단 후 재실행하면 남은 행만 처리한다. 원래 `played_at`·`created_at`·행 수를 바꾸지 않는다.
   - 대량 백필이 배포 시간을 넘길 수 있으면 같은 로직을 관리 명령(`manage.py backfill_legacy_players`)으로도 제공하고, 마이그레이션은 작은 데이터에서만 즉시 처리하게 한다(스테이징 측정 후 결정).
3. **호환 쓰기 종료**: `SCORES_REQUIRE_PLAYER=on`, `SCORES_REQUIRE_RUN=on`. 무인증 제출은 401/400.
4. **최종 백필 + 대조**: `manage.py backfill_legacy_players` 재실행 → `source=legacy AND player IS NULL` 행이 0인지 확인. 레거시 Player 수, 연결된 행 수, 기간별 랭킹 상위 N이 전환 전후 같은지(동명 분리 효과 제외) 리포트.
5. **새 랭킹 활성화**: `SCORES_LEADERBOARD_BY_PLAYER=on`.

3~5는 PR 8(전환)에서 운영 절차로 실행하고, 각 단계의 통과 기준을 체크리스트로 남긴다.

### 4.4 롤백

- **운영 롤백 = 코드·플래그 전환.** 새 쓰기가 시작된 뒤에는 이것만 쓴다.
  - `SCORES_LEADERBOARD_BY_PLAYER=off`: 닉네임 기준 호환 모드 랭킹으로 돌아간다. `flagged`/ban 기록은 호환 모드에서도 계속 제외된다(호환 모드 GET도 새 코드이므로). 동명 Player는 다시 합쳐져 보인다.
  - `SCORES_REQUIRE_*=off`: 무인증 제출을 다시 받는다(`source=legacy`, `player=null`로 저장되므로 이후 다시 백필 가능).
  - 이전 버전 코드로 되돌리기(재배포)는 가능하지만, **구버전 GET은 `status`를 읽지 않으므로 `flagged` 기록이 랭킹에 노출되고 ban도 무시된다.** 이 노출을 감수할 수 있을 때만 쓴다.
- **물리적 역마이그레이션**(`migrate scores 0004` 등)은 신규 run 쓰기가 시작되기 전에만 허용한다. 그 뒤에 실행하면 `ScoreRun`, 판정, Player 귀속이 사라진다. 꼭 필요하면 먼저 `ScoreRun`/`Player`/`PlayerCredential`을 내보내고 복구 절차를 스테이징에서 검증한다.
- 역함수 범위:
  - `scores.0006` 역함수: `legacy_batch="0006"`인 레거시 Player에 연결된 `ScoreAttempt(source=legacy)`/`Score`의 `player`만 null로 되돌리고, 그 레거시 Player 중 **다른 데이터가 참조하지 않는 것만** 삭제한다. 새 경로 행과 관리자가 수정한 Player는 건드리지 않는다.
  - `scores.0005`/`playlogs.0003`/`players.0001` 역방향은 Django 기본 스키마 역전환이며 위 조건에서만 쓴다.
- 스테이징 검증(PR 6 완료 조건): 운영 DB를 PostgreSQL 스테이징에 복원 → 정방향 마이그레이션 → 새 경로·호환 경로 쓰기 → 플래그 롤백 → 코드 롤백 → 재적용 → 백필 재실행. 각 단계에서 행 수와 랭킹 결과를 비교한다(`docs/railway_staging.md`).
- 최종 정리(호환 경로 코드 제거, `Score.nickname` 의존 제거)는 안정화 후 별도 PR로 하고, 그 PR부터는 코드 롤백 범위가 줄어듦을 명시한다.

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

### PR 2. `players` 앱: Player, 기기별 자격 증명, 인증, 스로틀 (선행: D2, D3, D5)

- 파일: `backend/players/{models,views,urls,authentication,throttles,admin,tests}.py`, `backend/players/migrations/0001_initial.py`, `backend/config/settings.py`(`INSTALLED_APPS`, 캐시, 스로틀 비율, `NUM_PROXIES`), `backend/config/urls.py`(`api/players/`).
- 내용: 2.3~2.5. `POST /api/players/`(발급, 유효한 쿠키가 있으면 기존 Player 반환), `GET/PATCH /api/players/me/`(표시 이름 규칙, 변경 이력, 변경 속도 제한), `DELETE /api/players/me/credential`(이 기기 로그아웃). `public_tag` 충돌 재시도.
- 테스트: 원문 비밀값 미저장, 만료·폐기·위조 자격 증명 401과 `WWW-Authenticate`/본문 코드, ban 403, 발급 429 + `Retry-After`, 표시 이름 정규화(제어 문자, 양방향 문자, NFKC 후 길이, casefold 길이), 태그 충돌 재시도, CSRF 없는 상태 변경 거부, 인증 클래스가 기존 이벤트/계정 뷰에 적용되지 않음.
- 완료 조건: 기존 테스트 통과, 새 API 단독 동작.

### PR 3a. 스키마, run 발급, 원자적 제출 (플래그 뒤)

- 파일: `backend/scores/{models,views,urls,services,tests}.py`, `backend/scores/migrations/0005_player_run.py`, `backend/playlogs/migrations/0003_player_run.py`, `backend/playlogs/models.py`, `backend/config/settings.py`(플래그), `.github/workflows/ci.yml`(Django 잡에 PostgreSQL 서비스 매트릭스 추가).
- 내용: 2.3 스키마, `POST /api/scores/runs/`, 3.2 트랜잭션 계약(검사 규칙은 형식 검사만, 판정은 항상 accepted), 4.3-1의 쓰기 구분.
- 플래그 조합과 동작:

  | `SCORES_REQUIRE_PLAYER` | `SCORES_REQUIRE_RUN` | 자격 증명 없음 | 자격 증명 있음 + `run_id` 없음 | 잘못된 자격 증명 | 자격 증명 + `run_id` |
  |---|---|---|---|---|---|
  | off | off | 호환 경로 | 호환 경로(Player 무시) | 401 | 새 경로 |
  | on | off | 401 | 400 `run_required` | 401 | 새 경로 |
  | on | on | 401 | 400 `run_required` | 401 | 새 경로 |
  | off | on | 허용하지 않는 조합(설정 검사에서 오류) | | | |

  "자격 증명 없음"과 "잘못된 자격 증명"을 구분한다. 잘못된 자격 증명은 플래그와 무관하게 401이다.
- 테스트: 남의 run 404, 같은 run 같은 본문 재요청 → 같은 결과, 다른 본문 → 409, 만료 410, 저장 중 예외 후 run이 `issued`로 남고 재시도 성공, 호환 경로가 새 경로 Player의 `Score`를 갱신하지 않음(동명), PostgreSQL에서 동일 run 병렬 제출(하나만 성공), 같은 Player 다른 run 병렬 제출(최고점이 큰 값), 플래그 조합 전부.
- 완료 조건: 플래그 off에서 PR 1 테스트 통과, SQLite/PostgreSQL 둘 다 통과.

### PR 3b. 판정 규칙과 flagged 검토

- 파일: `backend/scores/validation.py`, `backend/scores/admin.py`, `backend/scores/tests.py`, `backend/config/settings.py`(상한 상수).
- 내용: 3.3 입력·시간·클리어·상한 규칙, 사유 코드, 관리자 승인/거부 액션(run·attempt·최고점을 한 트랜잭션에서 갱신, 원래 시각 유지), ban 액션.
- 테스트: 각 규칙 경계값(클리어 899/900초, 시간 허용 오차 ±5초, 상한 경계), 문자열·bool·NaN·큰 정수 400, 승인 후 최고점 재계산, 거부 후 랭킹·최고점 불변, 두 관리자가 동시에 같은 run을 처리(조건부 UPDATE로 하나만 반영).
- 완료 조건: 상한 상수가 보정 표본(3.3) 기준으로 정해져 PR 본문에 근거가 있음.

### PR 4. 플레이 로그 결합 저장 (백엔드)

- 파일: `backend/scores/views.py`(본문의 `playlog` 처리), `backend/playlogs/{models,views,tests}.py`, `docs/playlogs.md`.
- 내용: 3.4. 한 트랜잭션에서 `PlayLog(player, run)` 생성, 대조 규칙과 `playlog_mismatch`/`playlog_missing`, 새 경로 로그 불변. 구 `POST /api/playlogs/` 유지(run·player null).
- 테스트: 60초 미만(스냅샷 0), 정확히 60초, 스냅샷 개수 ±1, 120개 잘림, 로그 누락 flagged, 같은 run 로그 재전송 거부, 구 엔드포인트 동작 불변.
- 완료 조건: 기존 playlog 테스트·문서 갱신.

### PR 5. 프론트엔드 전환

- 파일: `src/api/scoreApi.js`, `src/scenes/GameScene.js`, `src/ui/overlayUi.js`, `src/ui/nicknameOverlay.js`, `src/ui/leaderboardOverlay.js`, `tests/frontend/scoreApi.test.js`(신설).
- 내용: 쿠키 자격 증명(`credentials: "include"` + CSRF), 시작 시 run 발급(메뉴 시작과 재시작 버튼 경로 모두), 점수+로그 한 요청 제출, `run_status=flagged` 표시, 2.4의 재발급 규칙, 닉네임 확정 시 `PATCH /api/players/me/`. run 발급 실패 시 게임은 시작하되 "이번 판은 기록되지 않음"을 표시. 오프라인 기록 보관은 하지 않음(D12).
- 테스트(`fakes.js` 패턴): 401만 재발급, 403/429/5xx 재발급 안 함, 진행 중 run에서 401 시 제출 생략, 재시작 시 새 run 발급, 이전 판의 늦은 응답이 새 판 상태를 덮지 않음, **`EventGameScene`(`serverControlled: true`)에서 일반 run 발급·점수 제출·로그 전송이 일어나지 않음**.
- 완료 조건: `npm test` 통과, 로컬 dev-stack에서 메뉴 시작·재시작·flagged 표시 확인.

### PR 6. 레거시 백필

- 파일: `backend/scores/migrations/0006_backfill_legacy_players.py`, `backend/scores/management/commands/backfill_legacy_players.py`, `backend/scores/tests.py`.
- 내용: 4.3-2, 4.4 역함수. `using=schema_editor.connection.alias`로 DB 별칭 존중.
- 테스트(`MigrationExecutor`): 닉네임 N개 → 레거시 Player N개, 중복 `Score` 대표행 선택, 원래 시각·행 수 보존, 재실행 시 추가 생성 없음, 백필 후 새로 들어온 호환 행만 다음 실행에서 처리, 역함수가 새 경로 행·참조된 Player를 건드리지 않음, 역방향 후 재적용.
- 완료 조건: 스테이징 PostgreSQL 복원본에서 4.4의 시나리오 통과, 실행 시간·잠금 시간 기록, 배치 크기 결정.

### PR 7. Player 기준 랭킹 코드 (플래그 설치, 기본 off)

- 파일: `backend/scores/views.py`, `backend/scores/tests.py`, `src/ui/leaderboardOverlay.js`, `src/ui/overlayUi.js`.
- 내용: 3.5. 태그 상시 표시, 레거시 표시, 내 기록 강조(`player_id`).
- 테스트: 동명 두 Player 분리, 한 Player 여러 이름 1줄, flagged·ban 제외, `player IS NULL` 레거시 미포함, 동점 정렬·tie-breaker, 전역 정렬 후 LIMIT, SQLite·PostgreSQL 결과 동일, 플래그 off 시 호환 모드.
- 완료 조건: 머지해도 플래그 off라 운영 동작 불변.

### PR 8. 전환 (운영 절차 + 기본값 변경)

- 파일: `backend/config/settings.py`(플래그 기본값), `docs/ranking_cutover.md`(신설 운영 체크리스트).
- 내용: 4.3-3~5를 순서대로 실행하는 절차와 통과 기준.
- 전환 시작 기준(날짜가 아니라 지표): 최근 7일 호환 경로 제출 비율이 X% 미만, 새 경로 4xx 비율이 Y% 미만, flagged 비율이 Z% 미만(오너가 수치 확정). 관리자 flagged 검토 도구(PR 3b) 동작 확인.
- 롤백 절차: 4.4. 플래그별로 무엇이 노출되는지 체크리스트에 적는다.
- 테스트: 기본값 on에서 무인증 제출 401, run 없는 제출 400, 플래그 조합 회귀.

### PR 9 (선택). 레거시 수동 이전 도구 (선행: D10)

- 기본 결정은 "하지 않음". 채택 시: 관리자 액션, 감사 기록 모델, 원본 보존, 같은 레거시 Player에 대한 동시 이전 방지(조건부 UPDATE).

### PR 10a (선택). Google 연결 백엔드 계약 (선행: D3, D4, D6, D14, D15, 6.3)

- 파일: `backend/players/{models,views,tests}.py`, `backend/accounts/views.py`(필요 시).
- 내용: 6.3 계약 구현. 테스트: 동시 연결, 다른 계정에 연결된 Player 연결 시도 거부, CSRF 없는 요청 거부, 세션만 있고 자격 증명 없음/자격 증명만 있고 세션 없음 거부, 두 기기, 기기별 폐기, ban 승계, 해제.

### PR 10b (선택). Google 연결 프론트

- 설정 화면의 연결/해제/복구 흐름, 이벤트 가입 흐름과의 관계(D15).

### PR 11 이후 (공통 엔진 의존). 재생 검증

- 지금은 로드맵이다. 공통 엔진 확정 뒤 별도 설계 보강을 거쳐 (1) 엔진 사양·결정성 fixture(같은 시드·입력 → 같은 결과), (2) 입력 로그 포맷·제출·크기 제한, (3) 재생 작업 큐·멱등성·실패 재시도, (4) 판정 상태와 랭킹 노출 정책을 각각 PR로 나눈다. 7장 참고.

---

## 6. 위험과 오너가 정할 선택지

### 6.1 위험

| 위험 | 영향 | 완화 |
|---|---|---|
| 저장소·쿠키 삭제로 기록을 잃음 | 사용자 불만 | 안내 문구, Google 연결(PR 10)로 복구 |
| 다계정 도배 | 랭킹 품질 | 역할별 속도 제한, ban, flagged 검토 |
| 공유 IP에서 정상 사용자가 제한됨 | 참여 저하 | 낮은 제한값, 429 안내, 지표 관찰 |
| 상한 오탐 | 정상 고득점 누락 | 거부 대신 flagged + 검토 |
| 구 클라이언트 캐시 | 전환 시 제출 실패 | 호환 경로 유지, 지표 기준 전환(PR 8) |
| 구버전 코드로 롤백 시 flagged 노출 | 랭킹 오염 | 플래그 롤백 우선, 코드 롤백은 감수 가능할 때만 |
| 백필이 배포 시간 초과 | 배포 실패 | 스테이징 측정, 관리 명령 분리 |
| Vercel 프리뷰에서 쿠키 미전송 | 프리뷰 테스트 불가 | 프리뷰 제출 비활성 또는 스테이징 도메인 |
| 1단계를 "검증됨"으로 오해 | 신뢰 과장 | 문구에 "검증" 사용 금지(3.1) |
| 표시 이름 유사 문자 사칭 | 혼란 | 태그 상시 표시, 신고, 변경 이력 |

### 6.2 결정 항목

| ID | 질문 | 선택지 | 추천 (2차) |
|---|---|---|---|
| D1 | 식별 방식 | A/B/C/D | **D**: Player 단위, B 먼저, 연결은 후속 |
| D2 | 닉네임 정책 | 강제 안 함 + 조건부 태그 / 강제 안 함 + 상시 태그 / 정규화 유니크 | **상시 고정 태그** + 2.2 이름 규칙 (변경) |
| D3 | 자격 증명 전달 | `Secure; HttpOnly` 쿠키 + CSRF / 헤더 + localStorage | **쿠키 + CSRF**, 기기별 자격 증명·미사용 만료·강제 폐기 (변경). 프리뷰 도메인 처리 방법도 함께 결정 |
| D4 | Google 연결 시 기존 Player | 기존 유지 / 최고점 병합 / 전체 병합 | **기존 대표 Player 유지, 병합 없음** (변경) |
| D5 | Player 위치 | 새 앱 / `scores` 안 | **새 앱 `players`** |
| D6 | 이벤트·일반 닉네임 | 통합 / 분리 | **분리**. 첫 연결 시 이벤트 닉네임은 요구하지 않음(이벤트 참여 시에만 기존 가입 흐름) |
| D7 | 재생 검증 도입 후 미검증·레거시 | 제외 / 구분 표시 | 그때 결정. 도입일, 구버전 지원 기간, 레거시·미검증 노출 범위를 함께 정함. 잠정: 별도 "검증됨" 랭킹 탭 |
| D8 | 랭킹 표시 이름 | 현재 이름 / 제출 당시 | **현재 이름**. 변경은 하루 1회 제한, 이력 보존, 신고 시 관리자에게 제출 당시 스냅샷 표시 (보강) |
| D9 | 레거시 노출 | 계속 / 숨김 | **계속 노출 + "이전 기록" 표시**. 원래 시각 유지로 1년 뒤 자연 소멸 (보강) |
| D10 | 레거시 회수 | 자동 / 수동 / 없음 | **없음(기본)**. 독립 증거가 있을 때만 감사 기록이 남는 수동 이전 허용 여부를 오너가 선택 (변경) |
| D11 | 상한 위반 | 거부 / flagged | **flagged**. 사유 코드·근거 보존, 검토 기한(예: 14일, 넘으면 자동 거부), 승인 시 원래 시각 유지·최고점 재계산, 조건부 UPDATE로 동시 처리 방지 (보강) |
| D12 | 로그 누락·오프라인 | flagged / 거부 / 로컬 보관 후 재전송 | **누락은 flagged, 오프라인 보관·재전송은 하지 않음** (신규) |
| D13 | 데이터 보존 | | **IP는 캐시 TTL로만**, flagged·rejected run 근거는 180일, 레거시 원본 무기한 (신규) |
| D14 | 계정 삭제 시 | 기록 삭제 / 익명화 보존 | **연결 해제 후 Player 익명화(표시 이름 → `Player #tag`), 기록 보존** (신규) |
| D15 | 일반 전용 Google 연결이 이벤트 닉네임을 예약하는가 | 예약 / 미예약 | **미예약**. 이벤트 참여 시 기존 가입 흐름으로 정함 (신규) |
| D16 | 전환 지표 X/Y/Z (PR 8) | | 오너가 수치 확정 (신규) |

### 6.3 Google 연결 권한 계약 (PR 10a 선행)

- **계정당 대표 Player 1개**: `Player.user`에 부분 유니크 제약(`user IS NOT NULL`).
- **두 자격을 독립적으로 검증**: 연결 요청은 (1) 유효한 Player 자격 증명 쿠키와 (2) 로그인된 Django 세션(Google로 로그인한 `User`)을 둘 다 요구하고, CSRF 검사를 거친다. 둘 중 하나라도 없으면 거부한다.
- 현재 첫 Google 로그인은 이벤트 닉네임 가입을 끝내야 세션이 생긴다. 일반 연결만 원하는 사용자를 위해 닉네임 없이 `User`를 만드는 별도 가입 경로가 필요한지 결정한다(D15). 그 경로를 만들면 `GoogleAccount.event_nickname` NOT NULL 제약과 충돌하므로 모델 조정이 필요하다.
- **연결(link)**, 한 트랜잭션:
  - Player가 이미 다른 `User`에 연결돼 있으면 거부(덮어쓰기 금지).
  - `User`에 대표 Player가 없으면 이 Player를 대표로 지정.
  - 있으면 이 기기에 대표 Player의 새 `PlayerCredential`을 발급(복구). 현재 기기의 원래 Player는 그대로 남고, 진행 중 run은 원래 Player 소유로 끝난다.
- **해제(unlink)**: `Player.user=null`. 자격 증명은 유지.
- **기기별 폐기**: 계정 화면에서 대표 Player의 자격 증명 목록을 보고 개별 폐기.
- **ban 승계**: ban된 Player는 연결·복구 불가. 계정에 연결된 대표 Player가 ban되면 그 계정으로 새 대표를 지정할 수 없다.
- **감사 기록**: 연결·해제·복구·폐기 이벤트를 `PlayerAccountEvent`(player, user, action, at)로 남긴다.
- **탈취 대응**: 사용자가 계정으로 로그인해 대표 Player의 모든 자격 증명을 폐기하고 현재 기기에만 새로 발급받을 수 있다.
- 병합은 기본적으로 하지 않는다. 나중에 병합을 도입한다면 `Score` 최고점 복사만으로는 기간 랭킹(`ScoreAttempt` 기반)이 바뀌지 않으므로, 시도를 옮기되 원래 시각·판정·출처를 유지하고 중복 이전을 막는 규칙이 필요하다.

---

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
