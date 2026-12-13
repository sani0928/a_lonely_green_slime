import hashlib
import hmac
import json
import secrets
from datetime import timedelta
from uuid import UUID

from django.conf import settings
from django.db import transaction
from django.http import JsonResponse
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.csrf import ensure_csrf_cookie
from django.views.decorators.http import require_GET, require_POST
from redis.exceptions import RedisError

from accounts.models import EventConsent
from accounts.session import remaining_session_ms
from .models import EventRun
from .services import CONSENT_VERSION, MAX_RUN_SECONDS, event_status, make_ticket, ranking_rows, refresh_prizes, state_hash


def _json(request):
    try:
        return json.loads(request.body or "{}")
    except json.JSONDecodeError:
        return None


def _event_account(request):
    if not request.user.is_authenticated or not hasattr(request.user, "google_account"):
        return None
    return request.user.google_account


def _recent_active_runs(user):
    return EventRun.objects.filter(
        user=user, status=EventRun.Status.ACTIVE,
        started_at__gt=timezone.now() - timedelta(seconds=MAX_RUN_SECONDS),
    )


def _serialize_status(request):
    info = event_status()
    account = _event_account(request)
    active_run = _recent_active_runs(request.user).first() if account else None
    return {
        "status": info["status"],
        "consent_version": CONSENT_VERSION,
        "starts_at": info["event"].starts_at.isoformat() if info["event"] else None,
        "ends_at": info["event"].ends_at.isoformat() if info["event"] else None,
        "entry_closes_at": info["entry_closes_at"].isoformat() if info["entry_closes_at"] else None,
        "active_run_id": str(active_run.id) if active_run else None,
        "max_play_seconds": MAX_RUN_SECONDS,
        "authenticated": bool(account),
        "nickname": account.event_nickname if account else None,
        "consented": bool(account and EventConsent.objects.filter(user=request.user, version=CONSENT_VERSION).exists()),
        "game_ws_url": settings.EVENT_GAME_WS_URL,
        "authoritative_ready": settings.EVENT_AUTHORITATIVE_CORE_READY,
    }


@ensure_csrf_cookie
@require_GET
def current(request):
    data = _serialize_status(request)
    data["signup_required"] = bool(request.session.get("google_pending_claims"))
    if data["authenticated"]:
        data["session_remaining_ms"] = remaining_session_ms(request)
    return JsonResponse(data)


@require_POST
def accept_consent(request):
    account = _event_account(request)
    if not account:
        return JsonResponse({"detail": "Google login is required."}, status=401)
    EventConsent.objects.get_or_create(user=request.user, version=CONSENT_VERSION)
    return JsonResponse({"ok": True, "version": CONSENT_VERSION})


@require_POST
def create_entry(request):
    account = _event_account(request)
    if not account:
        return JsonResponse({"detail": "Google login is required."}, status=401)
    info = event_status()
    if info["status"] != "open":
        return JsonResponse({"detail": "The event is currently unavailable.", "status": info["status"]}, status=409)
    if timezone.now() > info["entry_closes_at"]:
        return JsonResponse({"detail": "New event entry has closed."}, status=409)
    if not EventConsent.objects.filter(user=request.user, version=CONSENT_VERSION).exists():
        return JsonResponse({"detail": "Event consent is required."}, status=403)
    if not settings.EVENT_AUTHORITATIVE_CORE_READY:
        return JsonResponse({"detail": "The verified event game is being prepared."}, status=503)
    run = _recent_active_runs(request.user).filter(event=info["event"]).first()
    if run is not None:
        # Keep the original entry flow usable if the first ticket request or socket failed.
        return _entry_ticket(run, resume=False)
    with transaction.atomic():
        run = EventRun.objects.create(
            event=info["event"], user=request.user, started_at=timezone.now(),
            seed=secrets.token_hex(32),
        )
        response = _entry_ticket(run, resume=False)
        if response.status_code != 200:
            transaction.set_rollback(True)
    return response


@require_POST
def resume_entry(request):
    if not _event_account(request):
        return JsonResponse({"detail": "Google login is required."}, status=401)
    payload = _json(request)
    try:
        run_id = UUID(payload["run_id"])
        run = EventRun.objects.get(id=run_id, user=request.user)
    except (AttributeError, KeyError, TypeError, ValueError, EventRun.DoesNotExist):
        return JsonResponse({"detail": "Unknown run."}, status=404)
    if run.status == EventRun.Status.FINISHED:
        return JsonResponse({"run_id": str(run.id), "result": {"score": run.score}})
    if run.status != EventRun.Status.ACTIVE:
        return JsonResponse({"detail": "This run has ended."}, status=409)
    if not settings.EVENT_AUTHORITATIVE_CORE_READY:
        return JsonResponse({"detail": "The verified event game is being prepared."}, status=503)
    return _entry_ticket(run, resume=True)


def _entry_ticket(run, *, resume):
    try:
        ticket = make_ticket(run, resume=resume)
    except RuntimeError as exc:
        return JsonResponse({"detail": str(exc)}, status=503)
    except RedisError:
        return JsonResponse({"detail": "Event ticket service is temporarily unavailable."}, status=503)
    return JsonResponse({"run_id": str(run.id), "ticket": ticket, "ws_url": settings.EVENT_GAME_WS_URL, "max_play_seconds": MAX_RUN_SECONDS})


@require_GET
def leaderboard(request):
    info = event_status()
    event = info["event"]
    if event is None:
        return JsonResponse({"high_score": [], "aggregate": []})
    data = {}
    for kind in ("high_score", "aggregate"):
        data[kind] = [
            {"rank": index + 1, "nickname": row["user"].google_account.event_nickname, "score": row["score"], "achieved_at": row["achieved_at"].isoformat()}
            for index, row in enumerate(ranking_rows(event, kind, limit=20))
        ]
    return JsonResponse(data)


def _internal_valid(request):
    if not settings.EVENT_INTERNAL_SECRET:
        return False
    signature = request.headers.get("X-Event-Signature", "")
    expected = hmac.new(settings.EVENT_INTERNAL_SECRET.encode(), request.body, hashlib.sha256).hexdigest()
    return secrets.compare_digest(signature, expected)


@csrf_exempt
@require_POST
@transaction.atomic
def finalize_run(request):
    if not _internal_valid(request):
        return JsonResponse({"detail": "Unauthorized event server."}, status=401)
    payload = _json(request)
    if not payload:
        return JsonResponse({"detail": "Invalid JSON."}, status=400)
    try:
        run = EventRun.objects.select_for_update().get(id=payload["run_id"])
    except (EventRun.DoesNotExist, KeyError, ValueError):
        return JsonResponse({"detail": "Unknown run."}, status=404)
    if run.status != EventRun.Status.ACTIVE:
        result = {"ok": True, "status": run.status, "idempotent": True}
        if run.status == EventRun.Status.FINISHED:
            result["score"] = run.score
        return JsonResponse(result)
    score = max(0, int(payload.get("score", 0)))
    play_seconds = min(MAX_RUN_SECONDS, max(0.0, float(payload.get("play_seconds", 0))))
    run.score = score
    run.play_seconds = play_seconds
    run.is_clear = bool(payload.get("is_clear", False))
    run.pause_used = bool(payload.get("pause_used", False))
    run.final_state_hash = state_hash(payload.get("state", {}))
    run.finished_at = timezone.now()
    run.status = EventRun.Status.FINISHED
    run.save(update_fields=["score", "play_seconds", "is_clear", "pause_used", "final_state_hash", "finished_at", "status"])
    refresh_prizes(run.event)
    return JsonResponse({"ok": True, "status": run.status, "score": run.score})
