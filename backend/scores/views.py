from datetime import timedelta
import re

from django.conf import settings
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from rest_framework import status
from rest_framework.decorators import api_view, authentication_classes
from rest_framework.response import Response

from players.models import Player
from players.throttles import RankingThrottle
from players.views import PlayerAPIView

from .models import Score, ScoreAttempt, ScoreRun
from .services import MAX_SUBMISSION_BYTES, InvalidSubmission, parse_submission, submit_score_run
from .validation import RUN_LIFETIME


PERIOD_DAYS = {"7d": 7, "30d": 30, "1y": 365}


def _generate_auto_player_nickname():
    """Generate the next PlayerN nickname for anonymous submissions."""
    names = Score.objects.filter(
        Q(player__isnull=True) | Q(player__is_legacy=True), nickname__startswith="Player"
    ).order_by().values_list("nickname", flat=True)
    # A historical attempt can have a legacy owner without a surviving best.
    # Reserve the original grouping key, independent of the current display name.
    reserved = Player.objects.filter(
        is_legacy=True, legacy_nickname__startswith="Player"
    ).values_list("legacy_nickname", flat=True)
    max_n = 0
    pattern = re.compile(r"^Player(\d+)$")
    for name in names.union(reserved, all=True).iterator():
        m = pattern.match(name)
        if not m:
            continue
        try:
            n = int(m.group(1))
        except (TypeError, ValueError):
            continue
        if n > max_n:
            max_n = n
    candidate = f"Player{max_n + 1}"
    if len(candidate) <= Score._meta.get_field("nickname").max_length:
        return candidate

    # A user can explicitly submit Player followed by 26 nines. Truncating
    # the successor would silently group it with an existing legacy player.
    # Only on overflow, fill a gap and exclude pending attempts and player
    # names as well as legacy keys, using one snapshot across all four sources.
    score_names = Score.objects.filter(nickname__startswith="Player").order_by()
    attempt_names = ScoreAttempt.objects.filter(nickname__startswith="Player").order_by()
    display_names = Player.objects.filter(display_name__startswith="Player")
    occupied = set(score_names.values_list("nickname", flat=True).union(
        attempt_names.values_list("nickname", flat=True),
        display_names.values_list("display_name", flat=True),
        reserved,
    ).iterator())
    number = 1
    while f"Player{number}" in occupied:
        number += 1
    return f"Player{number}"


def _has_hangul(value: str):
    return any(
        "\u3131" <= ch <= "\u318e" or "\uac00" <= ch <= "\ud7a3"
        for ch in value
    )


def _validate_nickname(nickname: str):
    """
    Validate nickname length.

    Empty nickname and "Player" are handled by the caller as auto names.
    Korean nicknames are limited to 2-20 chars; others are 2-32 chars.
    """
    if not nickname or nickname == "Player":
        return None

    length = len(nickname)
    if length < 2:
        return "Nickname must be at least 2 characters."
    if _has_hangul(nickname) and length > 20:
        return "Korean nicknames must be 2-20 characters (including spaces)."
    if not _has_hangul(nickname) and length > 32:
        return "Nicknames must be 2-32 characters (including spaces)."
    return None


def _get_period_leaderboard(since, limit):
    attempts = (
        ScoreAttempt.objects.public().filter(played_at__gte=since)
        .only("nickname", "score", "play_seconds")
        .order_by("-score", "-played_at", "-id")
    )
    seen = set()
    data = []
    for attempt in attempts.iterator():
        if attempt.nickname in seen:
            continue
        seen.add(attempt.nickname)
        data.append(
            {
                "nickname": attempt.nickname,
                "score": attempt.score,
                "play_seconds": attempt.play_seconds,
            }
        )
        if len(data) >= limit:
            break
    return data


def _record_legacy(nickname, score, play_seconds):
    candidates = Score.objects.filter(player__isnull=True, nickname=nickname)
    while True:
        # Read outside the transaction so SQLite's first statement is a write.
        # The backfill may move this row or another POST may improve its score.
        existing = candidates.first()
        with transaction.atomic():
            if existing is None:
                Score.objects.create(nickname=nickname, score=score)
                best, outcome = score, "created"
            else:
                best = max(score, existing.score)
                changed = candidates.filter(pk=existing.pk, score=existing.score).update(
                    score=best, last_played_at=timezone.now()
                )
                if not changed:
                    continue
                outcome = "updated" if score > existing.score else "kept"
            ScoreAttempt.objects.create(
                nickname=nickname, score=score, play_seconds=play_seconds, status=ScoreAttempt.Status.ACCEPTED,
            )
            return Response(
                {"nickname": nickname, "score": best, "status": outcome},
                status=status.HTTP_201_CREATED if outcome == "created" else status.HTTP_200_OK,
            )


@api_view(["GET", "POST"])
@authentication_classes([])
def score_list(request):
    if request.method == "POST":
        if settings.SCORES_WRITES_PAUSED:
            return Response({"code": "writes_paused"}, status=status.HTTP_503_SERVICE_UNAVAILABLE)
        if not settings.SCORES_LEGACY_WRITES:
            return Response({"code": "legacy_closed"}, status=status.HTTP_410_GONE)
        raw_nickname = (request.data.get("nickname") or "").strip()
        try:
            score_val = max(0, int(request.data.get("score", 0)))
        except (TypeError, ValueError):
            score_val = 0
        try:
            raw_play_seconds = request.data.get("play_seconds", None)
            play_seconds = None if raw_play_seconds is None else max(0.0, float(raw_play_seconds))
        except (TypeError, ValueError):
            play_seconds = None

        if raw_nickname == "" or raw_nickname == "Player":
            nickname = _generate_auto_player_nickname()
        else:
            error = _validate_nickname(raw_nickname)
            if error:
                return Response({"detail": error}, status=status.HTTP_400_BAD_REQUEST)
            nickname = raw_nickname

        return _record_legacy(nickname, score_val, play_seconds)

    period = (request.GET.get("period") or "30d").lower()
    days = PERIOD_DAYS.get(period, 30)
    try:
        limit = min(int(request.GET.get("limit", 10)), 100)
    except (TypeError, ValueError):
        limit = 10

    since = timezone.now() - timedelta(days=days)
    return Response(_get_period_leaderboard(since, limit))


class ScoreRunIssueThrottle(RankingThrottle):
    scope = "score_run_issue"

    def get_cache_key(self, request, view):
        return self.cache_format % {"scope": self.scope, "ident": request.user.pk}


class ScoreRunSubmitThrottle(ScoreRunIssueThrottle):
    scope = "score_run_submit"


class ScoreRunAPIView(PlayerAPIView):
    paused_methods = ("POST",)
    requires_new_path = True


class ScoreRunIssueView(ScoreRunAPIView):
    throttle_classes = (ScoreRunIssueThrottle,)
    check_player_methods = ("POST",)

    def post(self, request):
        issued_at = timezone.now()
        run = ScoreRun.objects.create(
            player=request.user,
            credential=request.auth,
            issued_at=issued_at,
            expires_at=issued_at + RUN_LIFETIME,
        )
        return Response(
            {"run_id": str(run.pk), "expires_at": run.expires_at},
            status=status.HTTP_201_CREATED,
        )


class ScoreRunSubmitView(ScoreRunAPIView):
    throttle_classes = (ScoreRunSubmitThrottle,)

    def post(self, request, run_id):
        try:
            if request.content_type.split(";", 1)[0].strip().lower() != "application/json":
                raise InvalidSubmission()
            submission = parse_submission(request.read(MAX_SUBMISSION_BYTES + 1), run_id)
            result = submit_score_run(run_id, request.user, submission)
        except InvalidSubmission:
            return Response({"code": "invalid_body"}, status=status.HTTP_400_BAD_REQUEST)

        self.refresh_credential_on_success = not result.replayed
        return Response(result.body, status=result.status)
