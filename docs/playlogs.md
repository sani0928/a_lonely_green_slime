# 플레이 로그 수집 가이드

이 문서는 회원가입 없이 수집하는 플레이 로그의 동작 원리, `playlogs_playlog` 테이블 칼럼 의미, 난이도 밸런스 개선에 활용하는 방법을 정리한다.

## 1) 기존 클라이언트의 수집 흐름

### 1.1 식별자 생성
- 프론트엔드(`src/api/scoreApi.js`)에서 브라우저 `localStorage`를 사용해 식별자를 만든다.
- `anonymous_id`: `anon_<random>` 형태의 브라우저 단위 익명 ID
- `run_id`: `run_<random>` 형태의 판(run) 단위 ID
- `anonymous_id`는 재방문 시 유지되고, `run_id`는 새 게임 시작 때마다 새로 생성된다.
- 최신 구현은 `crypto.randomUUID()`가 가능하면 이를 사용하고, 지원되지 않는 환경에서는 timestamp + random 문자열 조합으로 대체한다.

### 1.2 플레이 중 수집 (메모리)
- `GameScene`에서 게임 진행 중 로그를 메모리 변수에 누적한다.
- 피격 카운트:
  - `contact_hits` (본체 접촉 피격)
  - `projectile_hits` (발사체 피격)
  - `shooter_contact_hits` / `shooter_projectile_hits` (shooter 관련 피격)
- 1분 스냅샷:
  - `elapsedTime`이 60초, 120초, 180초...를 넘을 때마다 스냅샷 추가
  - 스냅샷 항목: `t_sec`, `minute`, `hp`, `max_hp`, `cells`, `attack`, `badges`, `kills`

### 1.3 게임 종료 시 전송
- `endGame()`에서 `submitPlayLog(payload)`를 호출한다.
- `payload`를 JSON으로 `POST /api/playlogs/`에 전송한다.
- 전송 데이터는 시작/종료 시각, 플레이 시간, 피격 통계, 킬/점수, 스냅샷 배열을 포함한다.
- 점수 제출 API(`/api/scores/`)로는 동일 런의 `play_seconds`도 함께 전달되어 리더보드에 플레이 시간이 표시된다.

### 1.4 백엔드 저장
- Django `playlogs` 앱의 `playlog_create` 뷰가 요청을 받는다.
- 숫자·날짜·스냅샷을 정리한 뒤 `score_run IS NULL`인 행만 `update_or_create(anonymous_id, run_id)`로 저장한다.
- 두 식별자 중 하나라도 `player:` 또는 `srun:`으로 시작하면 400을 반환한다. `SCORES_LEGACY_WRITES=off`이면 410을 반환한다.

### 1.5 점수와 함께 제출하는 새 경로 (PR 4, 기본 비활성)

`SCORES_NEW_PATH_ENABLED`의 기본값은 off다. 기존 클라이언트는 계속 1.3의 경로를 사용한다.
새 경로를 사용하는 클라이언트는 Player 쿠키와 CSRF 토큰으로 `POST /api/scores/runs/<run_id>/submit/`에 점수와 아래 `playlog` 객체를 함께 보낸다. 별도로 로그를 전송하지 않는다.

```json
{
  "started_at": "2026-01-31T12:00:00.000Z",
  "kills_total": 10,
  "contact_hits": 1,
  "projectile_hits": 2,
  "shooter_contact_hits": 0,
  "shooter_projectile_hits": 1,
  "snapshots": []
}
```

- 위 필드만 받으며 모두 필수다. 시작 시각은 시간대가 있는 ISO 8601 문자열로 보내고 서버는 UTC로 정규화한다. 스냅샷에는 `t_sec`와 `kills`가 필수다. 나머지 허용 필드는 3절을 따른다.
- 전체 본문은 64 KiB 이하, 스냅샷은 최대 120개, 각 카운터와 스냅샷 숫자는 0~1,000,000 범위의 정수다. 형식 오류(`playlog: null` 포함)나 한도 초과는 400 `invalid_body`이며 run을 다시 제출할 수 있다.
- 서버가 제출 점수에서 `play_seconds`, `final_score`, `is_clear`를 가져오고 판정 시각을 `ended_at`에 기록한다. 기존 최고점이 더 높아도 이번 판의 점수를 저장한다.
- 60초 미만이면 스냅샷은 0개다. 그 외에는 `min(120, floor(play_seconds / 60))`에서 ±1개까지 허용한다. `t_sec`는 엄격히 증가하고 마지막 값은 플레이 시간 + 1초 이하여야 한다. 마지막 `kills`는 `kills_total` 이하여야 한다.
- 만료·클리어·시간 위반으로 거부되면 로그를 만들지 않는다. 그 외에 로그가 통째로 빠지면 `playlog_missing`, 위 대조에 실패하면 `playlog_mismatch`로 검토를 기다린다. 두 사유는 점수 상한 초과보다 우선한다. 검토 대기(`flagged`) 상태에서는 attempt와 제출한 로그만 저장하고 최고점과 공개 랭킹에 반영하지 않는다. 누락된 로그는 생성하지 않는다.
- run 판정과 attempt·로그·최고점·영수증은 한 트랜잭션에서 저장한다. 동일한 요청을 재전송하면 영수증을 반환한다. 로그만 바꿔도 409가 되며, 누락된 로그를 나중에 추가할 수도 없다. 결합 저장 전 발급된 영수증은 기존 점수 필드만으로 대조한다.
- 관리자가 승인하면 로그가 유지된다. 거부하거나 14일이 지나 만료 명령으로 처리하면 attempt와 로그가 삭제된다. 재시도로 삭제된 로그가 복원되지 않는다.

## 2) `playlogs_playlog` 테이블 칼럼 설명

| 칼럼 | 타입 | 의미 |
|---|---|---|
| `id` | bigint PK | 로그 행 ID |
| `anonymous_id` | varchar(64), index | 기존 `anon_<random>` 또는 새 경로 `player:<player_uuid>` |
| `run_id` | varchar(64), index | 기존 `run_<random>` 또는 새 경로 `srun:<score_run_uuid>` |
| `player_id` | UUID FK, nullable | 새 경로의 Player |
| `score_run_id` | UUID FK, unique, nullable | 새 경로의 ScoreRun |
| `started_at` | datetime, nullable | 게임 시작 시각(프론트 기준 ISO 문자열) |
| `ended_at` | datetime, nullable | 게임 종료 시각 |
| `play_seconds` | float | 총 플레이 시간(초) |
| `contact_hits` | unsigned int | 본체 접촉 피격 횟수 |
| `projectile_hits` | unsigned int | 발사체 피격 횟수 |
| `shooter_contact_hits` | unsigned int | shooter 본체 접촉 피격 횟수 |
| `shooter_projectile_hits` | unsigned int | shooter 발사체 피격 횟수 |
| `kills_total` | unsigned int | 총 처치 수 |
| `final_score` | int | 최종 점수 |
| `is_clear` | bool | 15분 도달(클리어 달성) 여부 |
| `snapshots` | JSON | 1분 단위 스냅샷 배열 |
| `created_at` | datetime | 서버 저장 시각 |

추가 제약:
- `(anonymous_id, run_id)` 유니크 제약
  - 기존 경로는 같은 키로 갱신할 수 있다. 새 경로는 한 run에 로그를 최대 한 건만 만들고 이후 수정하지 않는다.

## 3) `snapshots` JSON 구조

`snapshots`는 아래 객체들의 배열이다.

```json
{
  "t_sec": 300,
  "minute": 5,
  "hp": 4,
  "max_hp": 8,
  "cells": 5,
  "attack": 32,
  "badges": ["critical", "runner"],
  "kills": 148
}
```

## 4) 개발자가 로그를 활용하는 방법 (예시)

### 4.1 난이도 곡선 점검
- `play_seconds` 분포로 이탈 구간 파악
  - 예: 6~9분 구간에서 급격히 많이 죽으면 중반 스파이크 의심
- `is_clear` 비율로 목표 난이도 확인
  - 예: 클리어율이 과도하게 낮으면 후반 압박 완화 필요
- 15분 이후 생존 시간 분포로 Endless 구간 압박 확인
  - 예: 클리어 직후 급사 비율이 높으면 15분 이후 난이도 상승이 과도할 가능성

### 4.2 피격 원인 분석
- `contact_hits` vs `projectile_hits` 비교로 사망 주원인 분리
- `shooter_*` 비중이 높으면 shooter 탄속/쿨다운/등장비율 조정 검토

### 4.3 성장 대비 생존력 분석
- 스냅샷에서 `minute`별 `hp`, `cells`, `attack`, `kills` 추세 확인
- 같은 시간대라도 성장치가 높은데 사망이 빠르면 적 HP/스폰/원거리 압박 과다 가능성

### 4.4 뱃지 밸런스 검증
- 스냅샷 `badges`와 `play_seconds`/`final_score`를 함께 보면
  - 특정 뱃지 조합 과강/과약
  - 리스크-리턴 뱃지(`regen`, `blood_hungry`) 체감 난이도
  를 실데이터로 확인할 수 있다.

## 5) 운영 팁

- 현재 방식은 비회원 기반의 익명 로그라 기기/브라우저가 바뀌면 다른 유저로 잡히는 한계가 존재한다.
- 밸런스 조정 목적에는 충분히 유효하며, 구현/운영 비용이 낮다.
- 분석 정확도를 높이려면 날짜 범위(패치 전/후)로 나눠 비교하는 것을 권장한다.
- `final_score`는 사망 시점 기준 최종 점수이며, `is_clear=true`인 런은 15분 달성 후 사망 시점에 **1.5배 보너스가 반영된 값**이다.
