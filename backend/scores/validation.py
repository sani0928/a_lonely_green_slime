from datetime import timedelta
from decimal import Decimal, ROUND_CEILING

from django.conf import settings
from django.db.models import Case, Q, Value, When

from playlogs.validation import mismatch_evidence, playlog_reason

from .models import ScoreRun


RUN_LIFETIME = timedelta(hours=6)


def expected_score(submission):
    base = submission["base_score"]
    return (3 * base + 1) // 2 if submission["is_clear"] else base


def score_cap(seconds):
    return settings.SCORE_BASE_ALLOWANCE + settings.SCORE_MAX_PER_SECOND * Decimal(str(seconds))


def decision_fields(submission, now):
    """Build the ordered verdict as part of the first, conditional run UPDATE."""
    seconds = submission["play_seconds"]
    tolerance = settings.SCORE_CLOCK_TOLERANCE_SEC
    rejected = ScoreRun.Status.REJECTED
    rules = [(Q(expires_at__lte=now), rejected, "expired")]
    if submission["score"] != expected_score(submission) or (
        submission["is_clear"] and seconds < settings.SCORE_CLEAR_TIME_SEC - 1
    ):
        verdict, reason = rejected, "clear_mismatch"
    elif seconds > RUN_LIFETIME.total_seconds() + tolerance:
        # An unexpired run cannot be this long. Avoid overflowing timedelta.
        verdict, reason = rejected, "time_exceeds_wall_clock"
    else:
        # issued_at is stored to the microsecond. Never round excess time down.
        required_us = ((Decimal(str(seconds)) - tolerance) * 1_000_000).to_integral_value(
            rounding=ROUND_CEILING
        )
        latest_start = now - timedelta(microseconds=int(required_us))
        rules.append((Q(issued_at__gt=latest_start), rejected, "time_exceeds_wall_clock"))
        reason = playlog_reason(submission["playlog"], seconds)
        if reason:
            verdict = ScoreRun.Status.FLAGGED
        elif submission["base_score"] > score_cap(seconds):
            verdict, reason = ScoreRun.Status.FLAGGED, "score_above_cap"
        else:
            verdict, reason = ScoreRun.Status.ACCEPTED, ""
    return {
        "status": Case(
            *(When(condition, then=Value(status)) for condition, status, _ in rules),
            default=Value(verdict),
        ),
        "reason_code": Case(
            *(When(condition, then=Value(code)) for condition, _, code in rules),
            default=Value(reason),
        ),
    }


def decision_evidence(run, submission):
    if run.reason_code in ("", "expired"):
        return {}
    seconds = submission["play_seconds"]
    evidence = {
        "score": submission["score"],
        "base_score": submission["base_score"],
        "is_clear": submission["is_clear"],
        "play_seconds": seconds,
    }
    if run.reason_code == "clear_mismatch":
        evidence.update(
            expected_score=expected_score(submission),
            minimum_clear_seconds=settings.SCORE_CLEAR_TIME_SEC - 1,
        )
    elif run.reason_code == "time_exceeds_wall_clock":
        evidence.update(
            elapsed_seconds=(run.decided_at - run.issued_at).total_seconds(),
            tolerance_seconds=settings.SCORE_CLOCK_TOLERANCE_SEC,
        )
    elif run.reason_code == "playlog_mismatch":
        evidence.update(mismatch_evidence(submission["playlog"]))
    # A single reason code must not hide a simultaneous score-cap violation.
    if run.status == ScoreRun.Status.FLAGGED and submission["base_score"] > score_cap(seconds):
        evidence.update(
            base_allowance=settings.SCORE_BASE_ALLOWANCE,
            max_per_second=settings.SCORE_MAX_PER_SECOND,
            score_cap=float(score_cap(seconds)),
        )
    return evidence
