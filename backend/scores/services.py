import json
import re
from dataclasses import dataclass
from datetime import timedelta
from hashlib import sha256
from sys import float_info
from uuid import UUID

from django.conf import settings
from django.core.exceptions import ImproperlyConfigured
from django.db import transaction
from django.db.models import Value
from django.db.models.functions import Greatest
from django.utils import timezone

from players.models import Player
from playlogs.models import PlayLog
from playlogs.validation import InvalidPlayLog, normalize_playlog

from .models import Score, ScoreAttempt, ScoreRun
from .validation import decision_evidence, decision_fields


MAX_SUBMISSION_BYTES = 64 * 1024
MAX_SCORE = 2**31 - 1
CLIENT_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")
FLAGGED_REVIEW_WINDOW = timedelta(days=14)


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

    submission = {
        "run_id": str(run_id),
        "score": score,
        "base_score": base_score,
        "is_clear": is_clear,
        "play_seconds": float(play_seconds) or 0.0,
        "client_version": client_version,
    }
    if "playlog" in payload:
        submission["playlog"] = payload["playlog"]
    return submission


def update_player_best(player, score, played_at):
    best, created = Score.objects.get_or_create(
        player=player, defaults={"score": score, "nickname": player.display_name}
    )
    if created:
        # auto_now sets the creation time, even for a late moderator approval.
        Score.objects.filter(pk=best.pk).update(last_played_at=played_at)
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


def _digest(fields):
    encoded = json.dumps(fields, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return sha256(encoded.encode("utf-8")).hexdigest()


def _replay(run):
    return SubmissionResult(
        run.receipt_status, {**run.receipt_body, "run_status": run.status}, replayed=True
    )


@transaction.atomic
def submit_score_run(run_id, player, submission) -> SubmissionResult:
    owned_run = ScoreRun.objects.filter(pk=run_id, player=player)
    score_fields = {k: v for k, v in submission.items() if k != "playlog"}
    try:
        log = normalize_playlog(submission["playlog"]) if "playlog" in submission else None
    except InvalidPlayLog:
        # A pre-PR 4 receipt may have ignored even a malformed log. This path
        # is read-only, so it never upgrades a SQLite read lock to a writer.
        prior = owned_run.exclude(status=ScoreRun.Status.ISSUED).filter(
            request_digest=_digest(score_fields)
        ).first()
        if prior:
            return _replay(prior)
        raise InvalidSubmission() from None

    # Include null for an absent log so new missing-log receipts can never
    # be mistaken for a score-only digest when the client later adds a log.
    submission = {**score_fields, "playlog": log}
    digest = _digest(submission)
    minimum = _version_parts(settings.SCORES_MIN_CLIENT_VERSION)

    # Make the claim the first SQL statement. Two deferred SQLite transactions
    # cannot both upgrade a shared read lock to a writer, even with a busy timeout.
    now = timezone.now()
    consumed = 0
    if minimum is not None and _version_parts(submission["client_version"]) >= minimum:
        consumed = owned_run.filter(status=ScoreRun.Status.ISSUED).update(
            **decision_fields(submission, now),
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
            if run.request_digest == digest or run.request_digest == _digest(score_fields):
                return _replay(run)
            return SubmissionResult(409, {"code": "run_already_submitted"})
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
        expired = run.reason_code == "expired"
        receipt["code"] = "run_expired" if expired else run.reason_code
        receipt_status = 410 if expired else 422
    else:
        ScoreAttempt.objects.create(
            player=player,
            run=run,
            status=run.status,
            nickname=player.display_name,
            score=submission["score"],
            play_seconds=submission["play_seconds"],
        )
        if log is not None:
            PlayLog.objects.create(
                player=player,
                score_run=run,
                anonymous_id=f"player:{player.pk}",
                run_id=f"srun:{run.pk}",
                play_seconds=submission["play_seconds"],
                final_score=submission["score"],
                is_clear=submission["is_clear"],
                ended_at=now,
                **log,
            )
        if run.status == ScoreRun.Status.FLAGGED:
            receipt["code"] = run.reason_code
            receipt_status = 200
        else:
            best_status, best_score = update_player_best(player, submission["score"], now)
            receipt.update(status=best_status, score=best_score)
            receipt_status = 201 if best_status == "created" else 200

    owned_run.update(
        receipt_status=receipt_status, receipt_body=receipt,
        evidence=decision_evidence(run, submission),
    )
    return SubmissionResult(receipt_status, receipt)


@transaction.atomic
def review_flagged_run(run_id, *, approve, cutoff=None):
    """Only the first moderator (or expiry job) can change this run."""
    pending = ScoreRun.objects.filter(pk=run_id, status=ScoreRun.Status.FLAGGED)
    # The deadline belongs in the same conditional UPDATE as the status check.
    # At the boundary only the expiry job may decide, even if it runs late.
    if cutoff is None:
        pending = pending.filter(decided_at__gt=timezone.now() - FLAGGED_REVIEW_WINDOW)
    else:
        if approve:
            raise ValueError("The expiry job can only reject flagged runs.")
        pending = pending.filter(decided_at__lte=cutoff)
    target = ScoreRun.Status.ACCEPTED if approve else ScoreRun.Status.REJECTED
    if not pending.update(status=target):
        return False

    run = ScoreRun.objects.select_related("player").get(pk=run_id)
    attempt = ScoreAttempt.objects.get(
        run=run, player=run.player, status=ScoreAttempt.Status.FLAGGED
    )
    if approve:
        attempt.status = ScoreAttempt.Status.ACCEPTED
        attempt.save(update_fields=["status"])
        update_player_best(run.player, attempt.score, attempt.played_at)
    else:
        PlayLog.objects.filter(score_run=run).delete()
        attempt.delete()
    if run.player.is_legacy:
        Player.objects.filter(pk=run.player_id).update(legacy_modified=True)
    return True
