import json
import re
from dataclasses import dataclass
from hashlib import sha256
from sys import float_info
from uuid import UUID

from django.conf import settings
from django.core.exceptions import ImproperlyConfigured
from django.db import transaction
from django.db.models import Case, Value, When
from django.db.models.functions import Greatest
from django.utils import timezone

from .models import Score, ScoreAttempt, ScoreRun


MAX_SUBMISSION_BYTES = 64 * 1024
MAX_SCORE = 2**31 - 1
CLIENT_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")


class InvalidSubmission(ValueError):
    pass


def _invalid_json_constant(_value):
    raise InvalidSubmission()


def _version_parts(value):
    if isinstance(value, str) and len(value) <= 32 and CLIENT_VERSION.fullmatch(value):
        return tuple(map(int, value.split(".")))
    return None


def parse_submission(body, run_id):
    if len(body) > MAX_SUBMISSION_BYTES:
        raise InvalidSubmission()
    try:
        payload = json.loads(body.decode("utf-8"), parse_constant=_invalid_json_constant)
        if not isinstance(payload["run_id"], str) or UUID(payload["run_id"]) != run_id:
            raise InvalidSubmission()
        score = payload["score"]
        base_score = payload["base_score"]
        is_clear = payload["is_clear"]
        play_seconds = payload["play_seconds"]
        client_version = payload["client_version"]
    except (KeyError, TypeError, ValueError, RecursionError):
        raise InvalidSubmission() from None

    if not all(type(value) is int and 0 <= value <= MAX_SCORE for value in (score, base_score)):
        raise InvalidSubmission()
    if type(is_clear) is not bool:
        raise InvalidSubmission()
    if type(play_seconds) not in (int, float) or not 0 <= play_seconds <= float_info.max:
        raise InvalidSubmission()

    if _version_parts(client_version) is None:
        raise InvalidSubmission()

    # The PR 3a digest covers only the score submission fields. Keep this projection
    # stable for receipts issued before playlog data becomes part of the submission.
    return {
        "run_id": str(run_id),
        "score": score,
        "base_score": base_score,
        "is_clear": is_clear,
        "play_seconds": float(play_seconds) or 0.0,
        "client_version": client_version,
    }


def update_player_best(player, score, played_at):
    best, created = Score.objects.get_or_create(
        player=player, defaults={"score": score, "nickname": player.display_name}
    )
    if created:
        return "created", best.score

    best_query = Score.objects.filter(pk=best.pk)
    last_played_at = Greatest("last_played_at", Value(played_at))
    if best_query.filter(score__lt=score).update(score=score, last_played_at=last_played_at):
        return "updated", score
    best_query.update(last_played_at=last_played_at)
    return "kept", best_query.values_list("score", flat=True).get()


@dataclass(frozen=True)
class SubmissionResult:
    status: int
    body: dict
    replayed: bool = False


def _replay_or_conflict(run, digest):
    if run.request_digest != digest:
        return SubmissionResult(409, {"code": "run_already_submitted"})
    return SubmissionResult(
        run.receipt_status, {**run.receipt_body, "run_status": run.status}, replayed=True
    )


@transaction.atomic
def submit_score_run(run_id, player, submission) -> SubmissionResult:
    encoded = json.dumps(submission, sort_keys=True, separators=(",", ":"), allow_nan=False)
    digest = sha256(encoded.encode("utf-8")).hexdigest()
    owned_run = ScoreRun.objects.filter(pk=run_id, player=player)
    minimum = _version_parts(settings.SCORES_MIN_CLIENT_VERSION)

    # Make the claim the first SQL statement. Two deferred SQLite transactions
    # cannot both upgrade a shared read lock to a writer, even with a busy timeout.
    now = timezone.now()
    consumed = 0
    if minimum is not None and _version_parts(submission["client_version"]) >= minimum:
        consumed = owned_run.filter(status=ScoreRun.Status.ISSUED).update(
            status=Case(
                When(expires_at__lte=now, then=Value(ScoreRun.Status.REJECTED)),
                default=Value(ScoreRun.Status.ACCEPTED),
            ),
            reason_code=Case(When(expires_at__lte=now, then=Value("expired")), default=Value("")),
            decided_at=now,
            request_digest=digest,
            client_version=submission["client_version"],
        )

    run = owned_run.first()
    if run is None:
        return SubmissionResult(404, {"code": "run_not_found"})
    if not consumed:
        # Only a new submission needs the current minimum version.
        if run.status != ScoreRun.Status.ISSUED:
            return _replay_or_conflict(run, digest)
        if minimum is None:
            raise ImproperlyConfigured("SCORES_MIN_CLIENT_VERSION must be a dotted numeric version.")
        return SubmissionResult(400, {"code": "client_outdated"})

    receipt = {
        "player_id": str(player.pk),
        "public_tag": player.public_tag,
        "display_name": player.display_name,
        "nickname": player.display_name,
        "score": submission["score"],
        "status": None,
        "run_status": run.status,
    }
    if run.status == ScoreRun.Status.REJECTED:
        receipt["code"] = "run_expired"
        receipt_status = 410
    else:
        ScoreAttempt.objects.create(
            player=player,
            run=run,
            status=ScoreAttempt.Status.ACCEPTED,
            nickname=player.display_name,
            score=submission["score"],
            play_seconds=submission["play_seconds"],
        )
        best_status, best_score = update_player_best(player, submission["score"], now)
        receipt.update(status=best_status, score=best_score)
        receipt_status = 201 if best_status == "created" else 200

    owned_run.update(receipt_status=receipt_status, receipt_body=receipt)
    return SubmissionResult(receipt_status, receipt)
