"""Shared by scores.0006 and the catch-up command. Keep historical models usable."""

from contextlib import contextmanager
from secrets import choice
from unicodedata import normalize

from django.db import IntegrityError, connections, transaction
from django.db.models import Exists, OuterRef, Q, Value


BATCH_SIZE = 100
AUTO_ROW_LIMIT = 500
LOCK_KEY = 0x414C535F30303036  # ALS_0006


class BackfillBusy(RuntimeError):
    pass


@contextmanager
def _exclusive(alias):
    db = connections[alias]
    if db.vendor != "postgresql":  # SQLite development/test databases only.
        yield
        return
    # Session scope is intentional: each batch commits independently.
    with db.cursor() as cursor:
        cursor.execute("SELECT pg_try_advisory_lock(%s)", [LOCK_KEY])
        if not cursor.fetchone()[0]:
            raise BackfillBusy("Legacy player backfill already running.")
        try:
            yield
        finally:
            cursor.execute("SELECT pg_advisory_unlock(%s)", [LOCK_KEY])


def _tag():
    return "".join(choice("0123456789ABCDEFGHJKMNPQRSTVWXYZ") for _ in range(6))


def _legacy_player(players, name):
    for _ in range(8):
        tag = _tag()
        try:
            return players.select_for_update().get_or_create(
                is_legacy=True, legacy_nickname=name,
                defaults={
                    "public_tag": tag, "legacy_batch": "0006", "display_name": name,
                    "display_name_norm": normalize("NFKC", name).casefold(),
                },
            )
        except IntegrityError:
            if not players.filter(public_tag=tag).exists():
                raise
    raise RuntimeError("Could not allocate a unique legacy public tag.")


def _link_bests(scores, owners):
    # Include the incumbent even if its nickname snapshot differs. Lock the
    # candidates before comparing and detach old winners before assigning new ones.
    candidates = scores.select_for_update().filter(
        Q(player_id__in=owners.values()) | Q(player_id=None, nickname__in=owners)
    ).order_by("-score", "-last_played_at", "pk")
    winners = {}
    for pk, player_id, nickname in candidates.values_list("pk", "player_id", "nickname"):
        winners.setdefault(player_id or owners[nickname], (pk, player_id))
    changes = {owner: pk for owner, (pk, current) in winners.items() if current is None}
    if changes:
        scores.filter(player_id__in=changes).update(player_id=None)
        for owner, pk in changes.items():
            scores.filter(pk=pk).update(player_id=owner)
    return len(changes)


def backfill(apps, alias, *, automatic=False, batch_size=BATCH_SIZE):
    players = apps.get_model("players", "Player").objects.using(alias)
    attempts = apps.get_model("scores", "ScoreAttempt").objects.using(alias)
    scores = apps.get_model("scores", "Score").objects.using(alias)
    counts = {"players_created": 0, "attempts_linked": 0, "bests_changed": 0}
    with _exclusive(alias):
        if automatic:
            # A single statement defines both the limit and membership. Later
            # inserts (even for these same names) belong to the catch-up command.
            attempt_keys = attempts.order_by().annotate(is_attempt=Value(True)).values_list("pk", "is_attempt")
            score_keys = scores.order_by().annotate(is_attempt=Value(False)).values_list("pk", "is_attempt")
            keys = list(attempt_keys.union(score_keys, all=True)[:AUTO_ROW_LIMIT + 1])
            if len(keys) > AUTO_ROW_LIMIT:
                return {"deferred": True}
            attempts = attempts.filter(pk__in=[pk for pk, is_attempt in keys if is_attempt])
            scores = scores.filter(pk__in=[pk for pk, is_attempt in keys if not is_attempt])
        pending = attempts.filter(run_id=None, player_id=None).order_by()
        unlinked = scores.filter(player_id=None).order_by()
        # Non-winning Score rows stay unlinked forever. Advance by nickname,
        # not OFFSET or repeated LIMIT on a changing set of unlinked rows.
        last = None
        while True:
            sources = (pending, unlinked)
            if last is not None:
                sources = [q.filter(nickname__gt=last) for q in sources]
            left, right = [q.values_list("nickname", flat=True) for q in sources]
            names = list(left.union(right).order_by("nickname")[:batch_size])
            if not names:
                return counts
            with transaction.atomic(using=alias):
                owners = {}
                for name in names:
                    player, created = _legacy_player(players, name)
                    owners[name] = player.pk
                    counts["players_created"] += created
                    counts["attempts_linked"] += pending.filter(nickname=name).update(player_id=player.pk)
                counts["bests_changed"] += _link_bests(scores, owners)
            last = names[-1]


def reverse_backfill(apps, alias):
    Player = apps.get_model("players", "Player")
    players = Player.objects.using(alias).filter(is_legacy=True, legacy_batch="0006")
    attempts = apps.get_model("scores", "ScoreAttempt").objects.using(alias)
    scores = apps.get_model("scores", "Score").objects.using(alias)
    counts = {"players_deleted": 0, "modified_skipped": 0, "referenced_kept": 0}
    with _exclusive(alias):
        last = None
        while True:
            with transaction.atomic(using=alias):
                batch = players.select_for_update().order_by("pk")
                if last is not None:
                    batch = batch.filter(pk__gt=last)
                rows = list(batch.values_list("pk", "legacy_modified")[:BATCH_SIZE])
                if not rows:
                    return counts
                last = rows[-1][0]
                ids = [pk for pk, modified in rows if not modified]
                counts["modified_skipped"] += len(rows) - len(ids)
                attempts.filter(run_id=None, player_id__in=ids).update(player_id=None)
                scores.filter(player_id__in=ids).update(player_id=None)
                unused = players.filter(pk__in=ids, legacy_modified=False)
                # Protect even CASCADE references (credentials, name history).
                for relation in Player._meta.related_objects:
                    refs = relation.related_model._base_manager.using(alias).filter(
                        **{relation.field.attname: OuterRef("pk")}
                    )
                    unused = unused.filter(~Exists(refs))
                deleted, _ = unused.delete()
                counts["players_deleted"] += deleted
                counts["referenced_kept"] += len(ids) - deleted
