# Railway Staging Environment

> 이 문서는 별도 staging 환경의 과거 절차입니다. 현재 develop 구축과 운영 전환은 [Railway 프런트 배포 절차](railway_frontend.md)를 따릅니다. develop에서는 환경 복제나 운영 데이터 연결을 하지 않습니다.

`staging`은 운영과 분리된 통합 테스트 환경이다. 테스트 실행 기록, Redis 세션, Google OAuth 세션은 운영 환경과 절대로 공유하지 않는다.

## 한 번만 생성할 구성

1. Railway 프로젝트의 환경 선택 메뉴에서 `+ New Environment`를 눌러 `staging`을 만든다.
2. 운영 서비스 구성이 이미 있다면 `Duplicate Environment`를 선택한다. 아직 이벤트 서버가 없다면 `Empty Environment`를 선택해 아래 서비스를 만든다.
3. `staging`에 PostgreSQL 서비스(`Postgres`)와 Redis 서비스(`Redis`)를 추가한다.
4. Django 서비스의 Root Directory를 `/backend`로 설정하고, Railway Config File에 `/backend/railway.toml`을 지정한다. 이벤트 서버는 아래 [머지 직후 이벤트 서버 설정 전환](#머지-직후-이벤트-서버-설정-전환) 절차를 따른다.
5. Django와 이벤트 서버의 Public Domain을 각각 생성한다. 테스트용 프런트가 별도 도메인이라면 그 도메인도 준비한다.
6. Django와 이벤트 서버의 배포 브랜치를 `staging`으로 설정한다. 운영 서비스의 배포 브랜치는 `master`다.

Railway에서 환경을 복제하면 DB와 네트워크도 새 환경으로 분리된다. sealed secret은 복제되지 않으므로 아래 비밀값은 staging에 새로 입력한다.

## 머지 직후 이벤트 서버 설정 전환

배포 브랜치에 새 Dockerfile과 Railway 설정이 반영된 후에 진행한다. 머지 전에 루트를 바꾸면 Railway가 저장소 루트에서 기존 시작 명령을 실행해 이벤트 서버가 기동하지 못할 수 있다.

1. Railway에서 대상 환경의 이벤트 서버 **Settings**를 열고 **Root Directory**를 `/`로 설정한다.
2. **Railway Config File**을 `/event-server/railway.toml`로 설정한다.
3. 사용자 지정 **Build Command**와 **Start Command**를 모두 비우고 설정을 적용한다.
4. 명령 팔레트에서 **Deploy Latest Commit**을 실행한다. 배포 화면에서 최신 커밋 SHA와 `/health`의 `ok: true` 응답을 확인한다. [Railway 배포 작업](https://docs.railway.com/deployments/deployment-actions)
5. 운영 서비스에서 이후 자동 배포를 CI 성공 뒤에 시작하려면 **Settings**의 **Wait for CI**를 켠다. 이 저장소의 CI는 `master` push에서 실행된다. [Railway 자동 배포](https://docs.railway.com/deployments/github-autodeploys)

이벤트 서버의 `event-server/Dockerfile`은 저장소 루트를 빌드 컨텍스트로 사용한다. 이벤트 서버 의존성을 설치하고 공통 게임 규칙 `src/core/`와 상수 `src/config/constants.js`를 기존 경로 구조 그대로 이미지에 포함한다. Railway는 이벤트 서버 코드·의존성·배포 설정과 공통 게임 모듈을 감시한다. GitHub Actions는 같은 Dockerfile로 이미지를 빌드해 테스트를 실행하고, Redis에 연결한 서버가 `/health`에서 `ok: true`를 반환하는지 확인한다.

## Staging 변수

### Staging Django 서비스

| 변수 | 값 |
| --- | --- |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
| `EVENT_REDIS_URL` | `${{Redis.REDIS_URL}}` |
| `DJANGO_SECRET_KEY` | staging 전용의 긴 임의 문자열 |
| `DJANGO_DEBUG` | `0` |
| `DJANGO_SECURE_SSL_REDIRECT` | `1` |
| `ALLOWED_HOSTS` | `<staging-django-domain>` (`healthcheck.railway.app`은 코드에서 자동 추가) |
| `CORS_ALLOWED_ORIGINS` | `https://<staging-frontend-domain>` |
| `CSRF_TRUSTED_ORIGINS` | `https://<staging-frontend-domain>,https://<staging-django-domain>` |
| `GAME_FRONTEND_URL` | `https://<staging-frontend-domain>` |
| `GOOGLE_OAUTH_CLIENT_ID` | staging용 Google OAuth Client ID |
| `GOOGLE_OAUTH_CLIENT_SECRET` | staging용 Google OAuth Client Secret |
| `GOOGLE_OAUTH_REDIRECT_URI` | `https://<staging-django-domain>/auth/google/callback/` |
| `EVENT_INTERNAL_SECRET` | staging 전용의 긴 임의 문자열 |
| `EVENT_GAME_WS_URL` | `wss://<staging-event-server-domain>` |

### Staging 이벤트 서버 서비스

| 변수 | 값 |
| --- | --- |
| `EVENT_REDIS_URL` | `${{Redis.REDIS_URL}}` |
| `EVENT_INTERNAL_SECRET` | Django staging의 값과 정확히 동일 |
| `EVENT_FINALIZE_URL` | `https://<staging-django-domain>/api/events/internal/finalize/` |
| `EVENT_ALLOWED_ORIGIN` | `https://<staging-frontend-domain>` |

### Staging 프런트 빌드

별도 staging에서 Vite를 직접 빌드할 때 다음 변수를 설정한다. 운영 호스트 이외에는 운영 API 기본값이 없으며 Railway 프런트 이미지는 develop과 production만 지원한다.

| 변수 | 값 |
| --- | --- |
| `VITE_GAME_API_BASE_URL` | `https://<staging-django-domain>` |

## Google OAuth 설정

Google Cloud Console의 OAuth 클라이언트에 아래 Authorized redirect URI를 추가한다.

```text
https://<staging-django-domain>/auth/google/callback/
```

운영과 staging은 OAuth Client를 분리하는 편이 권장된다. 하나의 클라이언트를 공유한다면 staging redirect URI를 추가하고, 테스트 계정만 허용한다.

## 로컬 앱에서 Staging DB 사용

일반 프런트 개발은 [루트의 `npm run dev`](../README.md#로컬-개발)만 사용한다. 아래 설정은 로컬 Django와 이벤트 서버까지 직접 실행하는 `npm run dev:stack` 전용이다. 두 로컬 서버는 Railway staging의 DB와 Redis에 연결하고, 브라우저는 로컬 Django API를 호출한다.

1. Railway staging의 `Postgres`와 `Redis` 서비스에서 **Settings -> Networking -> Public Access**를 각각 추가한다.
2. `Postgres`의 `DATABASE_PUBLIC_URL`과 `Redis`의 `REDIS_PUBLIC_URL`을 복사한다. `DATABASE_URL`과 `REDIS_URL`은 Railway 내부 전용이므로 로컬에서 사용할 수 없다.
3. `backend/.env.local.example`을 `backend/.env.local`로 복사하고, 아래 값을 staging 공개 URL로 바꾼다. 로컬에서는 `DJANGO_DEBUG=1`, `DJANGO_SECURE_SSL_REDIRECT=0`을 유지해야 브라우저의 HTTP 프리플라이트 요청이 리다이렉트되지 않는다.

```env
DATABASE_URL=<Postgres의 DATABASE_PUBLIC_URL>
EVENT_REDIS_URL=<Redis의 REDIS_PUBLIC_URL>
EVENT_INTERNAL_SECRET=<staging Django와 이벤트 서버가 공유할 개발용 비밀값>
EVENT_GAME_WS_URL=ws://localhost:8081
GOOGLE_OAUTH_REDIRECT_URI=http://localhost:8000/auth/google/callback/
```

4. `event-server/.env.local.example`을 `event-server/.env.local`로 복사한다. `EVENT_REDIS_URL`과 `EVENT_INTERNAL_SECRET`은 Django와 같은 staging 값을 사용하고, 다음 값을 확인한다.

```env
EVENT_FINALIZE_URL=http://localhost:8000/api/events/internal/finalize/
EVENT_ALLOWED_ORIGIN=http://localhost:5173
```

5. Google Cloud Console에 로컬 redirect URI를 추가한다.

```text
http://localhost:8000/auth/google/callback/
```

6. 처음 한 번만 `backend` 폴더에서 `.\.venv\Scripts\python.exe manage.py migrate`를 실행한 뒤, 저장소 루트에서 `npm run dev:stack`을 실행한다.

`backend/.env.local`과 `event-server/.env.local`은 Git에서 제외된다. Railway staging의 `DATABASE_PUBLIC_URL`과 `REDIS_PUBLIC_URL`만 사용하며, 운영 데이터베이스·Redis URL을 복사해서는 안 된다. 공개 TCP 연결은 네트워크 egress 비용이 발생할 수 있으므로 테스트를 마치면 Public Access를 해제한다.

## 배포 전 확인

1. Django `https://<staging-django-domain>/health/`가 `ok`를 반환하는지 확인한다.
2. 이벤트 서버 `https://<staging-event-server-domain>/health`가 `ok: true`를 반환하는지 확인한다.
3. staging 프런트에서 Google 로그인, 동의, 이벤트 입장, WebSocket 연결, 30초 재접속, 점수 확정을 테스트한다.
4. Django Admin에서 테스트 기록과 경품 후보를 검토한 뒤 테스트 데이터를 정리한다. staging에서는 실제 경품 메일을 발송하지 않는다.
