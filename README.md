## [A lonely green slime](https://www.a-lonely-green-slime.com/)
픽셀 세계에 홀로 남은 초록 슬라임. 끝없이 몰려오는 몬스터를 피하고, 세포로 막아 내며 기어코 살아남을 것이다.. 
슬라임 조각과 뱃지를 모아 강해지고, 15분을 버티면 클리어를 달성할 수 있다!!

### 디렉토리 구조
- **root**: JS기반 웹게임 (`index.html`, `package.json`, `src/`, `assets/`, `docs/`)
- **root/backend**: Django기반 백엔드 (`scores`·`feedback`·`playlogs` API, 앱)

### 로컬 개발

Node.js 24와 npm을 설치하고 원하는 최신 `develop` 코드를 로컬에 준비합니다. Windows PowerShell에서 저장소 루트로 이동해 실행합니다. 공백이나 한글이 있는 경로는 `Set-Location -LiteralPath '경로'`로 열 수 있습니다.

```powershell
npm run dev
```

- `http://127.0.0.1:5173/`을 엽니다. Google 콜백이 이 주소로 고정돼 있어 5173 포트를 사용 중이면 실행이 중단됩니다. 기존 개발 서버를 종료한 뒤 다시 실행하세요. `/ko/`는 한국어이며 `/`는 저장된 설정과 브라우저 언어를 따릅니다. 영어는 설정에서 선택할 수 있습니다.
- 현재 폴더의 파일을 그대로 실행합니다. Git 브랜치나 작업 파일을 자동으로 변경하지 않습니다. CSS는 저장 즉시 갱신되며 JS 변경은 페이지를 다시 불러올 수 있습니다. 종료는 Ctrl+C입니다.
- 루트에 `node_modules`가 없으면 처음 한 번만 잠금 파일로 설치합니다. 기존 설치는 지우지 않습니다. 설치가 중단됐거나 Vite가 빠졌다면 `npm install --include=dev`로 복구합니다.

**실제 Railway develop 공유 데이터에 반영됩니다.** 점수, 플레이 로그, 피드백 등에는 테스트 데이터만 사용하세요. 로컬 DB, Redis, Python, Railway CLI 또는 별도 환경 변수는 필요 없습니다. 연결 문자열과 비밀키를 로컬에 복사하지 마세요.

| 로컬 경로 | 연결 대상 |
| --- | --- |
| `/api/`, `/auth/` | [개발 프런트](https://frontend-develop-9127566e.up.railway.app)의 통합 프록시를 거쳐 develop Django와 PostgreSQL 사용 |
| `/__event` | 로컬 WebSocket을 `wss://nodejs-develop-231c841b.up.railway.app/`으로 전달합니다. 이벤트 서버가 develop Redis를 사용합니다. |

이 명령은 루프백에서만 수신합니다. 빌드용 `VITE_GAME_API_BASE_URL`과 `.env`를 읽지 않으며 개발 서버 장애 시 운영으로 전환하지 않습니다. 브라우저가 보낸 출처를 확인한 뒤 개발 프런트의 출처로 전달합니다. 쿠키는 로컬 전용 이름을 쓰며 Secure, HttpOnly, SameSite 속성과 Django의 CSRF 검사를 유지합니다. 최신 Chrome에서 출력된 주소를 그대로 사용하세요.

**로컬 Google 로그인**은 [개발 환경의 최초 설정](docs/railway_frontend.md#개발-google-oauth) 이후 사용할 수 있습니다. 주간 이벤트에서 Google 로그인을 선택하면 인증 후 기존 로컬 경로(`/` 또는 `/ko/`)로 돌아옵니다. 처음 가입할 때는 닉네임을 입력하세요. 새로고침과 저장 후에도 세션이 유지되며 주간 이벤트에서 로그아웃할 수 있습니다. Railway 웹과 브라우저 세션은 분리됩니다.

콜백은 `http://127.0.0.1:5173/auth/google/callback/`입니다. `localhost`로 바꾸면 쿠키를 공유할 수 없습니다. Google의 `redirect_uri_mismatch` 오류는 승인 URI의 주소·포트·끝 슬래시를, 로그인 시작 단계의 400 또는 502는 개발 Django의 설정과 배포 버전을 확인하세요.

로컬 Django와 이벤트 서버까지 실행하려면 [전체 스택 준비 절차](docs/railway_staging.md#로컬-앱에서-staging-db-사용)를 거친 뒤 `npm run dev:stack`을 사용합니다. 기존 `npm run dev:web`은 별도 개발 프록시 없이 Vite만 실행합니다.

### 검증 및 배포

`npm run test:assets`로 Vite 빌드 후 `/`와 `/ko/`에서 사용하는 게임 리소스의 경로를 확인할 수 있습니다.

Railway의 개발 환경과 운영 전환은 [프런트 배포 및 롤백 절차](docs/railway_frontend.md)를 따릅니다.

### 버전 히스토리
- **v0.9.0 (26.03.01)**: 게임 시스템, 리더보드, 설정, 게임 가이드 구현
- **v0.9.1 (26.03.02)**: 닉네임 입력·리더보드 기록 갱신 방식 개편, 일부 뱃지 효과 미적용 버그 해결
- **v0.9.2 (26.03.03)**: 몬스터 행동 패턴 변경, 익명 보장 유저 로그 db 테이블 추가, 페이즈(1, 2, 3) 시스템 도입, 난이도 밸런스 조정
- **v0.9.3 (26.03.06)**: 클리어 달성 시간 단축(30분 -> 15분) 및 Endless 시스템 도입, 배경 음악 추가, 네비게이션/마그넷 뱃지 효과 기본 시스템으로 이전
- **v0.9.4 (26.06.05)**: 보스 몬스터 추가, 파칭코 티켓 추가, 뱃지 추가, 몬스터 도트 그래픽 개편, 난이도 밸런스 조정, 일부 문구 수정
- **v0.9.5 (26.06.07)**: 보스 패턴 추가, HUD 개편, 체력 포션 추가, 메인에서 랭킹 조회 기능 추가, 리더 보드 API 개편
- **v0.9.6 (26.09.01)**: 이벤트 모드, 계정 및 이벤트 기록 API 추가, 이벤트 모드의 서버 판정 및 재접속 지원
