# Railway 프런트 배포와 롤백

## 2026-12-13 확인한 상태

- GitHub 기본 브랜치는 `master`다. `00c5e82`에 Vercel Production과 Railway production 배포가 모두 기록됐다. 운영 주소 [게임](https://a-lonely-green-slime.com/)은 Vercel, www는 경로를 유지해 대표 주소로 307 리디렉션한다. [API](https://api.a-lonely-green-slime.com/health/)와 관리자 전용 호스트는 Railway django에 연결되어 있다. [이벤트 서버](https://nodejs-production-ec480.up.railway.app/health)는 별도 서비스다.
- production의 django와 Node.js는 모두 `master`를 추적한다. 조회 당시 Wait for CI는 django에서 꺼져 있고 Node.js에서 켜져 있었다. Node.js의 최근 배포는 Railpack으로, 저장소의 이벤트 Dockerfile과 다르다. 운영 설정 변경은 별도 승인 후 진행한다.
- `develop`은 같은 커밋에서 생성했다. [Railway develop](https://railway.com/project/b70ad84c-8cb4-4981-bcfb-9c4ba57a47c6?environmentId=b961416e-8cd1-4e0d-9317-6a018fc09b3b)은 빈 환경에 새 PostgreSQL, Redis와 독립 볼륨 두 개를 만들었다. 세 앱 서비스 모두 `develop`과 Wait for CI에 연결했다. 리뷰 전 프런트와 Django 정적 파일 수정은 develop 전용 테스트 업로드다. **브랜치에는 아직 해당 변경이 없다.** 승인한 변경을 develop에 반영하기 전에 Deploy Latest Commit을 실행하면 프런트 빌드가 실패하거나 관리자 페이지가 다시 깨질 수 있다.
- [개발 게임](https://frontend-develop-9127566e.up.railway.app/ko/) · [개발 Django](https://django-develop-26e38b34.up.railway.app/health/) · [개발 이벤트](https://nodejs-develop-231c841b.up.railway.app/health). 개발 URL은 공개되어 있고 검색 색인 제외 헤더는 접근을 제한하지 않는다. 합성 데이터와 테스트 계정만 사용한다.

## 배포 단위

| 서비스 | 저장소 루트 기준 작업 경로 | 빌드 및 시작 | 성공 조건 |
| --- | --- | --- | --- |
| frontend | `/` | Dockerfile 경로 `frontend/Dockerfile`. 추가 빌드·시작 명령을 비우고 이미지의 Caddy를 사용 | `/health` 200 및 본문 `ok` |
| django | `/backend` | 기존 `/backend/railway.toml`. Python 의존성 설치와 collectstatic, 배포 직전 migrate, Gunicorn 실행 | `/health/` 200, 관리자 로그인 화면과 CSS 200 |
| Node.js | `/` | 개발은 `event-server/Dockerfile`. 별도 시작 명령 없이 공유 엔진을 포함한 이미지 실행 | `/health` JSON에서 ok 확인 |
| Postgres, Redis | 해당 없음 | 환경마다 새 인스턴스와 별도 영구 볼륨, 내부 네트워크만 사용 | 마이그레이션 성공, 이벤트 서버의 Redis 연결 성공 |

Railway 서비스 설정에서 Dockerfile 경로와 헬스 경로를 지정한다. 루트에 공용 Dockerfile을 두지 않는다. frontend의 변경 감시 대상은 `/frontend/**`, `/index.html`, `/ko/**`, `/assets/**`, `/public/**`, `/src/**`, `/package*.json`, `/vite.config.js`다. Node.js는 `/event-server/**`, `/src/core/**`, `/src/config/constants.js`를 감시한다. 이벤트 서버 경로가 달라지면 엔진 의존성과 함께 갱신한다.

[Railway의 기존 구성 파일 지원 종료 안내](https://docs.railway.com/guides/config-as-code)에 따라 새 서비스에는 railway.toml을 지정할 수 없다. 기존 Django 설정도 **2027-01-01 전**에 서비스 설정 또는 별도 승인한 IaC로 옮기고 다시 검증한다. 옮길 때는 다음 세 단계와 헬스 경로를 빠뜨리지 않는다.

1. 빌드에서 `pip install -r requirements.txt && python manage.py collectstatic --noinput`을 실행한다. WhiteNoise 매니페스트가 없으면 관리자 로그인이 500을 반환할 수 있다.
2. 배포 직전 해당 환경에서만 `python manage.py migrate --noinput`을 실행한다. 배포 로그의 적용 내역과 `python manage.py showmigrations --plan`을 확인한다. 신규 DB의 관리자 계정은 필요할 때 해당 환경에서 별도로 만든다.
3. `gunicorn config.wsgi:application --bind 0.0.0.0:$PORT`로 시작한다. 개발 프런트의 내부 프록시는 django의 내부 포트 8080을 사용한다. Railway 헬스 체크 호스트는 Django 설정에서 자동으로 허용한다. 헬스 요청을 HTTPS 리디렉션으로 막지 않는다.

## 환경 격리와 변수 점검

값을 로그, 문서, PR에 붙여 넣지 않는다. 환경을 복제하거나 운영 덤프, 볼륨, 접속 문자열, 서명 키, 세션, OAuth 자격 증명을 개발로 가져오지 않는다. 프로젝트 공통 변수를 상속하지 않았는지, 서비스 참조의 대상 환경·도메인·볼륨 ID가 맞는지 배포 전에 확인한다.

| 대상 | 변수 이름 | 확인할 내용 |
| --- | --- | --- |
| frontend | `PORT`, `RAILWAY_ENVIRONMENT_NAME`, `RAILWAY_PUBLIC_DOMAIN`, `VITE_GAME_API_BASE_URL` | [Docker 빌드 인자](https://docs.railway.com/builds/dockerfiles)로 전달된 공개 API origin을 검사한다. 개발은 해당 프런트의 Railway HTTPS origin, 운영은 기존 운영 API의 HTTPS origin만 허용한다. 끝 슬래시 없이 설정하고 변경하면 재빌드한다. Vite에 비밀값을 넣지 않는다. |
| django | `DATABASE_URL`, `DJANGO_SECRET_KEY`, `DJANGO_DEBUG`, `DJANGO_SECURE_SSL_REDIRECT`, `PORT` | 같은 환경의 Postgres를 참조하고 독립 키를 생성한다. 디버그를 끄고 TLS 종료 및 헬스 응답을 확인한다. |
| django | `ALLOWED_HOSTS`, `CORS_ALLOWED_ORIGINS`, `CSRF_TRUSTED_ORIGINS`, `GAME_FRONTEND_URL`, `SESSION_COOKIE_SAMESITE`, `CSRF_COOKIE_SAMESITE` | 호스트 목록에는 해당 API와 필요한 관리자 호스트를 허용한다. 개발에서는 프록시가 전달하는 프런트 호스트도 포함한다. origin은 스킴 포함, 경로 없이 정확히 지정한다. 자격 증명 허용, Secure, Lax 및 호스트 전용 쿠키를 유지한다. |
| django | `EVENT_GAME_WS_URL`, `EVENT_AUTHORITATIVE_CORE_READY`, `SCORES_NEW_PATH_ENABLED` | 해당 환경의 공개 WSS 주소를 지정한다. 이벤트 입장과 새 랭킹 경로는 각 기능 승인 전까지 비활성 상태로 둔다. |
| django 및 Node.js | `EVENT_REDIS_URL`, `EVENT_INTERNAL_SECRET` | 같은 환경의 Redis와 서명 키를 두 서비스만 공유한다. 환경 간 Redis를 공유하면 랭킹 요청 제한과 이벤트 상태가 섞인다. |
| Node.js | `PORT`, `EVENT_ALLOWED_ORIGIN`, `EVENT_FINALIZE_URL` | 정확히 한 개의 대표 프런트 origin을 허용한다. 결과 전송은 해당 Django의 HTTPS `/api/events/internal/finalize/`로 직접 보낸다. |
| Postgres 및 Redis | `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `PGDATA`, `DATABASE_URL`, `REDIS_PASSWORD`, `REDIS_URL` | 각각 새 인증 정보를 사용한다. Redis 인증과 영속화를 켜고 외부 TCP 프록시를 만들지 않는다. |

개발에서는 브라우저의 사이트 간 쿠키 제약을 피하도록 Caddy가 `/api/`와 `/auth/`를 [환경 내부 네트워크](https://docs.railway.com/networking/private-networking)로 전달한다. 결과 확정용 내부 경로는 프런트에서 404다. 운영은 기존 API 서브도메인에 직접 연결해 기존 세션과 플레이어 쿠키를 유지한다. 프런트가 API의 쿠키를 직접 읽을 수 없으므로 이벤트 쓰기 직전에 자격 증명을 포함해 `/api/players/csrf/`에서 새 토큰을 받는다. 로그인 이후 토큰이 교체된다.

### 개발 Google OAuth

1. [Google Auth Platform](https://console.cloud.google.com/auth/clients)에서 개발 전용 웹 애플리케이션 클라이언트를 만든다. [Audience](https://console.cloud.google.com/auth/audience)에서 테스트 사용자를 지정한다. [서버 방식](https://developers.google.com/identity/protocols/oauth2/web-server)이므로 JavaScript origin 등록은 필수가 아니다.
2. 브라우저 origin은 `https://frontend-develop-9127566e.up.railway.app`이다. 승인된 리디렉션 URI는 `https://frontend-develop-9127566e.up.railway.app/auth/google/callback/`이다. 끝 슬래시를 포함한다. 개발 콜백에 Django 직접 주소를 쓰면 로그인 시 저장한 세션 쿠키가 전달되지 않는다.
3. develop의 django에만 `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_URI`를 입력한다. 브랜치에 관리자 정적 파일 수정이 반영됐는지 확인한 후 해당 서비스만 다시 배포한다. OAuth 클라이언트가 없을 때는 로그인 및 실제 이벤트 E2E를 미검증으로 남긴다.
4. 같은 개발용 웹 클라이언트에 아래 네 URI를 추가해 기존 Railway URI와 함께 총 다섯 개를 등록한다. `GOOGLE_OAUTH_REDIRECT_URI`와 `GAME_FRONTEND_URL`은 유지한다. [Google의 웹 서버 리디렉션 규칙](https://developers.google.com/identity/protocols/oauth2/web-server#uri-validation)에 따라 끝 슬래시까지 일치시킨다.
   - `http://127.0.0.1:5173/auth/google/callback/`
   - `http://127.0.0.1:5174/auth/google/callback/`
   - `http://localhost:5173/auth/google/callback/`
   - `http://localhost:5174/auth/google/callback/`
5. Railway develop의 django에만 `GOOGLE_OAUTH_LOCAL_ENABLED=1`을 설정한다. `RAILWAY_ENVIRONMENT_NAME=develop`과 개발 프런트의 HTTPS 호스트도 검사한다. CORS·CSRF 허용 목록, 쿠키 정책과 운영 설정은 변경하지 않는다. 로컬에는 서버 키가 필요 없다.
6. `npm run dev`에서 Vite가 로그인 시작과 콜백을 같은 출처로 중계한다. Django는 세션에 저장한 리디렉션 URI와 state를 대조하고 서버에서 코드를 교환한다. Google 인증 이후 로컬 복귀 경로는 `/?event_signup=1`과 `/ko/?event_signup=1`만 허용한다. 기능을 끌 때는 개발 django의 `GOOGLE_OAUTH_LOCAL_ENABLED`를 제거한다.
7. [쿠키는 포트별로 격리되지 않는다](https://www.rfc-editor.org/rfc/rfc6265#section-8.5). Vite는 Django 세션 ID를 프로세스 메모리에 보관하고 브라우저에는 포트별 임의 식별자를 HttpOnly 쿠키로 보낸다. 게임의 로그인 요청과 인증 API 요청에 붙는 출처별 확인값은 Vite가 검사 후 제거한다. Google에서 돌아오는 일반 탐색은 진행 중인 로그인에만 허용한다. 주소창에서 로그인 URL을 직접 열면 확인값을 등록할 수 없으므로 게임 버튼으로 시작한다. 로그아웃하면 해당 식별자를 폐기한다. Vite 종료 시 로컬 매핑이 사라지며 서버 세션을 즉시 종료하려면 먼저 게임에서 로그아웃한다.

## 승인, 전환, 롤백

1. **머지 전** 운영 담당자가 Railway production의 앱별 소스, [자동 배포](https://docs.railway.com/deployments/github-autodeploys), 현재 SHA, DNS 레코드·TTL과 Vercel 정상 배포를 기록한다. 운영 자동 배포를 중지하고 Vercel 운영 배포도 보류한다. Wait for CI는 성공 후 배포를 허용하므로 정지 수단으로 쓰지 않는다. PR 미리보기는 운영과 분리한다.
2. 승인된 변경을 먼저 develop에 반영한다. CI에서 프런트 이미지, Django, 이벤트 테스트가 통과한 SHA와 실제 세 서비스의 배포 SHA를 비교한다. 테스트 업로드를 브랜치 배포로 교체한다. 개발용 DB에서 마이그레이션, 관리자, 빈 랭킹, Google 로그인과 가입, 동의, 입장, WSS, 30초 이내 재접속, 결과 확정 및 중복 방지를 검증한다. 실사용자나 경품 발송을 사용하지 않는다.
3. `node frontend/smoke.mjs https://frontend-develop-9127566e.up.railway.app`으로 개발 정적 응답을 확인한다. 브라우저에서 `/`, `/ko` → `/ko/`, 중첩 페이지 새로고침, 언어, 오디오와 폰트를 점검한다. HTML과 고정 이름 자산은 재검증, 해시 JS는 장기 캐시, 헬스는 저장 금지다. 없는 파일은 HTML 대신 404여야 한다. 개발 요청에 운영 호스트가 없는지, 허용하지 않은 origin에 CORS 헤더가 없는지 확인한다.
4. 운영 승인이 나면 **기존 Vercel을 유지**하고 Railway production에 frontend 인스턴스를 추가한다. 배포 대상을 승인한 master SHA로 고정하고 서비스별 설정을 비교한다. API, 관리자, 이벤트 도메인을 바꾸지 않는다. Django의 CORS·CSRF와 Google 리디렉션, 프런트 복귀 주소, 이벤트 허용 origin을 기존 대표 도메인에 맞춘다. 운영 DB 변경이 있으면 백업과 이전 버전 호환성을 먼저 검토한다.
5. 임시 Railway 주소에서 헬스와 정적 파일을 확인한다. 운영 API에 테스트 데이터를 쓰지 않는다. [커스텀 도메인](https://docs.railway.com/networking/domains/working-with-domains)에 apex와 www를 각각 등록한다. DNS 사업자의 apex 지원 방식과 Railway가 제시한 소유권 TXT 및 대상 레코드를 확인한다. TTL을 미리 낮추고 승인된 시간에 두 프런트 호스트만 전환한다. 두 호스트의 TLS 인증서, HTTPS, www 307의 경로·쿼리 보존, 대표 URL, 언어별 페이지, 캐시, API 및 WSS 오류율을 확인한다.
6. TLS 실패, SPA·자산 오류, 세션 손실이나 4xx·5xx 증가가 발생하면 기록한 두 호스트의 DNS를 Vercel로 되돌리고 정상 배포와 TLS를 확인한다. 필요시 Railway 앱도 호환되는 이전 이미지로 복구한다. DNS 복구는 DB 마이그레이션을 되돌리지 않는다. 데이터 삭제나 DB 역마이그레이션을 자동으로 하지 않는다.
7. DNS 전파와 관찰 기간이 지나고 오너가 승인한 후에만 Vercel의 도메인 연결, Git 연동, 환경변수 및 임시 API 기본값을 별도 작업으로 정리한다. 안정화 후 TTL과 승인된 자동 배포 정책을 복원한다.
