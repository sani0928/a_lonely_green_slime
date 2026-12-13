from datetime import datetime, timezone


MAX_SNAPSHOTS = 120
COUNTERS = {
    "kills_total", "contact_hits", "projectile_hits",
    "shooter_contact_hits", "shooter_projectile_hits",
}
SNAPSHOT_NUMBERS = {"t_sec", "minute", "hp", "max_hp", "cells", "attack", "kills"}


class InvalidPlayLog(ValueError):
    pass


def _counter(value):
    return type(value) is int and 0 <= value <= 1_000_000


def _valid_snapshot(item):
    if not isinstance(item, dict) or not {"t_sec", "kills"} <= item.keys():
        return False
    if item.keys() - SNAPSHOT_NUMBERS - {"badges"}:
        return False
    if not all(_counter(item[key]) for key in SNAPSHOT_NUMBERS & item.keys()):
        return False
    badges = item.get("badges", [])
    if not isinstance(badges, list):
        return False
    # PostgreSQL jsonb cannot store NUL or unpaired surrogates.
    for badge in badges:
        if not isinstance(badge, str) or "\x00" in badge:
            return False
        try:
            badge.encode("utf-8")
        except UnicodeEncodeError:
            return False
    return True


def normalize_playlog(log):
    """Validate the nested score payload without legacy coercion or truncation."""
    if not isinstance(log, dict) or log.keys() != COUNTERS | {"started_at", "snapshots"}:
        raise InvalidPlayLog()
    if not all(_counter(log[key]) for key in COUNTERS):
        raise InvalidPlayLog()
    snapshots = log["snapshots"]
    if not isinstance(snapshots, list) or len(snapshots) > MAX_SNAPSHOTS:
        raise InvalidPlayLog()
    if not all(_valid_snapshot(item) for item in snapshots):
        raise InvalidPlayLog()

    raw = log["started_at"]
    if not isinstance(raw, str):
        raise InvalidPlayLog()
    try:
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        started = datetime.fromisoformat(raw)
        if started.tzinfo is None:
            raise InvalidPlayLog()
        started = started.astimezone(timezone.utc)
    except (ValueError, OverflowError):
        raise InvalidPlayLog() from None
    return {**log, "started_at": started.isoformat()}


def _increasing(snapshots):
    return all(a["t_sec"] < b["t_sec"] for a, b in zip(snapshots, snapshots[1:]))


def playlog_reason(log, seconds):
    if log is None:
        return "playlog_missing"
    snapshots = log["snapshots"]
    expected = min(MAX_SNAPSHOTS, int(seconds // 60))
    if (seconds < 60 and snapshots) or abs(len(snapshots) - expected) > 1:
        return "playlog_mismatch"
    if not _increasing(snapshots):
        return "playlog_mismatch"
    if snapshots and (snapshots[-1]["t_sec"] > seconds + 1 or snapshots[-1]["kills"] > log["kills_total"]):
        return "playlog_mismatch"
    return ""


def mismatch_evidence(log):
    snapshots = log["snapshots"]
    return {
        "snapshot_count": len(snapshots),
        "last_t_sec": snapshots[-1]["t_sec"] if snapshots else None,
        "last_kills": snapshots[-1]["kills"] if snapshots else None,
        "kills_total": log["kills_total"],
        "increasing": _increasing(snapshots),
    }
