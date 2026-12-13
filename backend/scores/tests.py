import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from io import StringIO
from secrets import token_urlsafe
from threading import Barrier, Event
from unittest.mock import patch
from uuid import uuid4

from django.apps import apps
from django.contrib.admin.models import CHANGE, LogEntry
from django.contrib.auth import get_user_model
from django.contrib.contenttypes.models import ContentType
from django.core.cache import caches
from django.core.exceptions import ImproperlyConfigured
from django.core.management import call_command, CommandError
from django.db import OperationalError, connection
from django.db.migrations.executor import MigrationExecutor
from django.test import Client, TestCase, TransactionTestCase, override_settings
from django.utils import timezone as django_timezone

from players.authentication import CREDENTIAL_COOKIE, hash_secret
from players.models import Player, PlayerCredential
from playlogs.models import PlayLog

from . import backfill
from .models import Score, ScoreAttempt, ScoreRun
from .services import MAX_SUBMISSION_BYTES, review_flagged_run, update_player_best
from .views import ScoreRunIssueThrottle, ScoreRunSubmitThrottle


SCORES_URL = "/api/scores/"
NOW = datetime(2026, 1, 31, 12, tzinfo=timezone.utc)


class LegacyBackfillTests(TransactionTestCase):
    previous = ("scores", "0005_player_run")
    target = ("scores", "0006_backfill_legacy_players")
    unchanged = "players_created=0 attempts_linked=0 bests_changed=0"

    @override_settings(SCORES_WRITES_PAUSED=True)
    def migrate(self, target):
        MigrationExecutor(connection).migrate([target])

    def command(self, size=1):
        return call_command("backfill_legacy_players", batch_size=size, stdout=StringIO())

    def race_before(self, matches, operation, competing_write):
        """Commit on a second connection at the exact read/write boundary."""
        reached, resume = Event(), Event()

        def pause(execute, sql, params, many, context):
            if not reached.is_set() and matches(sql):
                reached.set()
                if not resume.wait(15):
                    raise TimeoutError("Waiting for competing write")
            return execute(sql, params, many, context)

        def run():
            try:
                with connection.execute_wrapper(pause):
                    return operation()
            finally:
                connection.close()

        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(run)
            try:
                self.assertTrue(reached.wait(10), "Expected SQL boundary not reached")
                competing_write()
            finally:
                resume.set()
            return future.result(timeout=15)

    def test_automatic_backfill_defers_all_if_snapshot_exceeds_limit(self):
        Score.objects.create(nickname="Mint", score=10)
        ScoreAttempt.objects.bulk_create([ScoreAttempt(nickname="Mint", score=10) for _ in range(498)])
        counts = self.race_before(
            lambda sql: " UNION " in sql,
            lambda: backfill.backfill(apps, connection.alias, automatic=True),
            lambda: ScoreAttempt.objects.bulk_create(
                [ScoreAttempt(nickname="Mint", score=80) for _ in range(502)]
            ),
        )
        self.assertEqual(counts, {"deferred": True})
        self.assertFalse(Player.objects.exists())
        self.assertEqual(ScoreAttempt.objects.filter(player=None).count(), 1000)
        self.assertEqual(Score.objects.filter(player=None).count(), 1)
        self.assertEqual(self.command(), "players_created=1 attempts_linked=1000 bests_changed=1")
        self.assertEqual(self.command(), self.unchanged)

    def test_automatic_backfill_does_not_expand_snapshot_for_new_rows(self):
        first = Score.objects.create(nickname="Mint", score=10)
        ScoreAttempt.objects.bulk_create([ScoreAttempt(nickname="Mint", score=10) for _ in range(499)])

        def insert():
            for name in ("Mint", "Other"):
                ScoreAttempt.objects.create(nickname=name, score=80)
                Score.objects.create(nickname=name, score=80)

        counts = self.race_before(
            lambda sql: " UNION " in sql and "nickname" in sql,
            lambda: backfill.backfill(apps, connection.alias, automatic=True),
            insert,
        )
        self.assertEqual(counts, {"players_created": 1, "attempts_linked": 499, "bests_changed": 1})
        self.assertEqual(Score.objects.get(player__isnull=False).pk, first.pk)
        self.assertEqual(ScoreAttempt.objects.filter(player=None).count(), 2)
        self.assertEqual(self.command(), "players_created=1 attempts_linked=2 bests_changed=2")
        self.assertEqual(self.command(), self.unchanged)

    def test_automatic_limit_counts_rows_even_if_one_table_is_empty(self):
        with patch.object(backfill, "AUTO_ROW_LIMIT", 2):
            for model in (Score, ScoreAttempt):
                for score in range(3):
                    model.objects.create(nickname="Mint", score=score)
                self.assertEqual(backfill.backfill(apps, connection.alias, automatic=True), {"deferred": True})
                self.assertFalse(Player.objects.exists())
                model.objects.filter(score=0).delete()
                counts = backfill.backfill(apps, connection.alias, automatic=True)
                self.assertEqual(counts["players_created"], 1)
                self.assertEqual(counts["attempts_linked"], 2 if model is ScoreAttempt else 0)
                self.assertEqual(counts["bests_changed"], 1 if model is Score else 0)
                backfill.reverse_backfill(apps, connection.alias)
                model.objects.all().delete()

    def test_legacy_post_reselects_after_backfill_moves_the_candidate(self):
        for incoming in (80, 5):
            name = f"Mint{incoming}"
            original = Score.objects.create(nickname=name, score=10)
            response = self.race_before(
                lambda sql: sql.startswith('UPDATE "scores_score" SET'),
                lambda: Client().post(SCORES_URL, {"nickname": name, "score": incoming},
                                      content_type="application/json"),
                self.command,
            )
            moved = Score.objects.get(pk=original.pk)
            self.assertIsNotNone(moved.player_id)
            self.assertEqual((moved.score, moved.last_played_at), (10, original.last_played_at))
            self.assertEqual(response.status_code, 201)
            self.assertEqual(response.json(), {"nickname": name, "score": incoming, "status": "created"})
            self.assertEqual(Score.objects.get(nickname=name, player=None).score, incoming)
            self.assertEqual(ScoreAttempt.objects.get(nickname=name).score, incoming)
            self.command()
            self.assertEqual(Score.objects.get(player_id=moved.player_id).score, max(incoming, 10))
            self.assertEqual(self.command(), self.unchanged)

    @override_settings(SCORES_LEGACY_WRITES=True, SCORES_WRITES_PAUSED=False)
    def test_live_predeploy_defers_small_dataset_until_old_writers_drain(self):
        self.migrate(self.previous)
        self.addCleanup(self.migrate, self.target)
        score = Score.objects.create(nickname="Mint", score=10)
        ScoreAttempt.objects.create(nickname="Mint", score=10)
        MigrationExecutor(connection).migrate([self.target])
        self.assertFalse(Player.objects.exists())
        # A pre-deploy worker still uses an unconditional instance save.
        score.score = 80
        score.save(update_fields=["score", "last_played_at"])
        self.assertEqual(self.command(), "players_created=1 attempts_linked=1 bests_changed=1")
        self.assertEqual(Score.objects.get(player__is_legacy=True).score, 80)
        self.assertEqual(self.command(), self.unchanged)

    def test_parallel_legacy_update_keeps_higher_score_and_both_attempts(self):
        Score.objects.create(nickname="Mint", score=10)

        def post(score):
            return Client().post(SCORES_URL, {"nickname": "Mint", "score": score},
                                 content_type="application/json")

        response = self.race_before(
            lambda sql: sql.startswith('UPDATE "scores_score" SET'),
            lambda: post(80), lambda: self.assertEqual(post(90).status_code, 200),
        )
        self.assertEqual(response.json(), {"nickname": "Mint", "score": 90, "status": "kept"})
        self.assertEqual(Score.objects.get().score, 90)
        self.assertCountEqual(ScoreAttempt.objects.values_list("score", flat=True), [80, 90])

    def snapshot(self):
        return (
            list(Score.objects.order_by("pk").values_list(
                "pk", "nickname", "score", "created_at", "last_played_at"
            )),
            list(ScoreAttempt.objects.order_by("pk").values_list(
                "pk", "nickname", "score", "played_at", "status", "run_id"
            )),
        )

    def test_initial_migration_catchup_and_exclusive_rerun(self):
        self.migrate(self.previous)
        self.addCleanup(self.migrate, self.target)
        Score.objects.create(nickname="Mint", score=1)
        old = Score.objects.create(nickname="Mint", score=2)
        ScoreAttempt.objects.create(nickname="Mint", score=2, status="accepted")
        initial = self.snapshot()
        self.migrate(self.target)
        self.assertEqual(self.snapshot(), initial)
        owner = Player.objects.get(legacy_nickname="Mint", is_legacy=True, legacy_batch="0006")
        self.assertEqual(ScoreAttempt.objects.get().player_id, owner.pk)
        self.assertEqual(Score.objects.get(player=owner).pk, old.pk)
        # A process from before 0005 does not know about player, status or run.
        with connection.cursor() as cursor:
            cursor.execute(
                "INSERT INTO scores_scoreattempt (nickname, score, played_at) VALUES (%s, %s, %s)",
                ["Mint", 3, NOW],
            )
        high = Score.objects.create(nickname="Mint", score=3)
        final = self.snapshot()
        self.assertEqual(self.command(), "players_created=0 attempts_linked=1 bests_changed=1")
        self.assertEqual(ScoreAttempt.objects.filter(player=owner).count(), 2)
        self.assertEqual(Score.objects.get(player=owner).pk, high.pk)
        self.assertEqual(Score.objects.filter(player=None).count(), 2)
        self.assertEqual(self.command(), self.unchanged)
        self.assertEqual(self.snapshot(), final)
        if connection.vendor == "postgresql":
            self.assert_exclusive_rerun()

    def assert_exclusive_rerun(self):
        entered, release = Event(), Event()
        original = backfill._legacy_player

        def hold(*args):
            entered.set()
            if not release.wait(10):
                raise TimeoutError("Waiting for competing backfill")
            return original(*args)

        def run():
            try:
                return self.command()
            finally:
                connection.close()

        with patch.object(backfill, "_legacy_player", hold), ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(run)
            try:
                self.assertTrue(entered.wait(10))
                with self.assertRaisesMessage(CommandError, "already running"):
                    self.command()
                with self.assertRaises(backfill.BackfillBusy):
                    backfill.backfill(apps, connection.alias, automatic=True)
                with self.assertRaises(backfill.BackfillBusy):
                    backfill.reverse_backfill(apps, connection.alias)
            finally:
                release.set()
            self.assertEqual(future.result(timeout=10), self.unchanged)

    def test_reverse_reapply_leaves_modified_referenced_moved_and_new_records(self):
        real = Player.objects.create(public_tag="REAL01", display_name="Mint")
        credential, _ = create_device(real)
        run = create_run(credential)
        new = ScoreAttempt.objects.create(nickname="Mint", score=10, run=run, player=real, status="accepted")
        best = Score.objects.create(nickname="Mint", score=10, player=real)
        for name in ("Mint", "Banned", "Device", "Log", "Moved", "Other"):
            ScoreAttempt.objects.create(nickname=name, score=2)
            Score.objects.create(nickname=name, score=2)
        other = Player.objects.create(
            public_tag="OTHER1", is_legacy=True, legacy_nickname="Other", legacy_batch="other"
        )
        self.command()
        legacy = {p.legacy_nickname: p for p in Player.objects.filter(is_legacy=True)}
        banned = legacy["Banned"]
        Player.objects.filter(pk=banned.pk).update(legacy_modified=True, is_banned=True)
        device, _ = create_device(legacy["Device"])
        log = PlayLog.objects.create(player=legacy["Log"], anonymous_id="old", run_id="old")
        ScoreAttempt.objects.filter(nickname="Moved").update(player=real)
        before = self.snapshot()
        self.addCleanup(self.migrate, self.target)
        self.migrate(self.previous)
        self.assertEqual(self.snapshot(), before)
        self.assertFalse(Player.objects.filter(pk__in=[legacy["Mint"].pk, legacy["Moved"].pk]).exists())
        self.assertTrue(PlayerCredential.objects.filter(pk=device.pk, player=legacy["Device"]).exists())
        self.assertTrue(PlayLog.objects.filter(pk=log.pk, player=legacy["Log"]).exists())
        for retained in (banned, other):
            self.assertTrue(Score.objects.filter(player=retained).exists())
            self.assertTrue(ScoreAttempt.objects.filter(player=retained).exists())
        self.assertEqual(Score.objects.filter(player=None).count(), 4)
        self.assertEqual(ScoreAttempt.objects.filter(player=None).count(), 3)
        self.migrate(self.target)
        self.assertEqual(self.command(), self.unchanged)
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(ScoreAttempt.objects.filter(pk=new.pk, player=real, run=run).exists())
        self.assertTrue(ScoreAttempt.objects.filter(nickname="Moved", player=real).exists())
        self.assertTrue(Score.objects.filter(pk=best.pk, player=real).exists())
        self.assertEqual(Score.objects.get(player__legacy_nickname="Mint").score, 2)
        self.assertFalse(ScoreAttempt.objects.filter(player=None).exists())

    def test_exact_keys_ties_and_auto_names_during_legacy_writes(self):
        real = Player.objects.create(public_tag="REAL01")
        Score.objects.create(nickname="Player90", player=real, score=999)
        ScoreAttempt.objects.create(nickname="mint", score=2)
        ScoreAttempt.objects.create(nickname="Mint", score=2)
        first = Score.objects.create(nickname="Player10", score=3)
        self.command()
        later = Score.objects.create(nickname="Player10", score=3)
        Score.objects.create(nickname="Player10", score=3)
        Score.objects.filter(pk=first.pk).update(last_played_at=NOW)
        Score.objects.filter(player=None).update(last_played_at=NOW + timedelta(seconds=1))
        self.command()
        self.assertEqual(Score.objects.get(player__is_legacy=True).pk, later.pk)
        self.assertEqual(ScoreAttempt.objects.values("player").order_by().distinct().count(), 2)
        self.assertEqual(Player.objects.filter(is_legacy=True, display_name_norm="mint").count(), 2)
        self.assertEqual(self.command(), self.unchanged)
        response = self.client.post(SCORES_URL, {"score": 1}, content_type="application/json")
        self.assertEqual(response.json()["nickname"], "Player11")
        self.assertTrue(Score.objects.filter(player=None, nickname="Player11").exists())

    @override_settings(SCORES_NEW_PATH_ENABLED=False, SCORES_LEGACY_WRITES=True, SCORES_WRITES_PAUSED=False)
    def test_mode_a_reserves_auto_names_after_backfill_but_keeps_explicit_names(self):
        def submit(name, score, expected):
            response = self.client.post(
                SCORES_URL, {"nickname": name, "score": score}, content_type="application/json"
            )
            self.assertEqual(response.status_code, 201)
            self.assertEqual(response.json()["nickname"], expected)

        submit("", 10, "Player1")
        self.command()
        first = Player.objects.get(legacy_nickname="Player1")
        submit("Player", 80, "Player2")
        submit("", 30, "Player3")
        self.command()
        self.assertEqual(Score.objects.get(player=first).score, 10)
        self.assertEqual(ScoreAttempt.objects.get(player=first).score, 10)
        for name, score in (("Player2", 80), ("Player3", 30)):
            owner = Player.objects.get(legacy_nickname=name)
            self.assertEqual(Score.objects.get(player=owner).score, score)
            self.assertEqual(ScoreAttempt.objects.get(player=owner).score, score)

        submit("Player1", 50, "Player1")
        self.assertEqual(Score.objects.get(player=first).score, 10)
        self.command()
        self.assertEqual(Player.objects.count(), 3)
        self.assertEqual(Score.objects.get(player=first).score, 50)
        self.assertCountEqual(ScoreAttempt.objects.filter(player=first).values_list("score", flat=True), [10, 50])
        self.assertEqual(self.command(), self.unchanged)

    def test_auto_name_reserves_backfilled_attempt_even_without_best(self):
        ScoreAttempt.objects.create(nickname="Player1", score=10)
        self.command()
        response = self.client.post(SCORES_URL, {"score": 80}, content_type="application/json")
        self.assertEqual(response.json()["nickname"], "Player2")
        self.command()
        self.assertEqual(ScoreAttempt.objects.get(player__legacy_nickname="Player1").score, 10)
        self.assertEqual(ScoreAttempt.objects.get(player__legacy_nickname="Player2").score, 80)

    def test_auto_name_overflow_after_backfilling_only_an_attempt(self):
        maximum = "Player" + "9" * 26
        ScoreAttempt.objects.create(nickname=maximum, score=10)
        backfill.backfill(apps, connection.alias, automatic=True)
        original = Player.objects.get(legacy_nickname=maximum)

        response = self.client.post(SCORES_URL, {"nickname": "", "score": 80}, content_type="application/json")
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()["nickname"], "Player1")
        self.assertEqual(Score.objects.get().nickname, "Player1")
        backfill.backfill(apps, connection.alias, automatic=True)
        self.assertEqual(ScoreAttempt.objects.get(player=original).score, 10)
        self.assertEqual(ScoreAttempt.objects.get(player__legacy_nickname="Player1").score, 80)

    def test_auto_name_overflow_skips_occupied_keys_and_preserves_explicit_maximum(self):
        maximum = "Player" + "9" * 26
        truncated = "Player1" + "0" * 25
        Score.objects.create(nickname=maximum, score=10)
        Score.objects.create(nickname=truncated, score=20)
        ScoreAttempt.objects.create(nickname="Player2", score=30)
        backfill.backfill(apps, connection.alias, automatic=True)
        Score.objects.create(nickname="Player1", score=40)
        ScoreAttempt.objects.create(nickname="Player3", score=50)
        Player.objects.create(public_tag="REAL04", display_name="Player4")

        for name, expected in (("Player", "Player5"), ("", "Player6"), (maximum, maximum)):
            response = self.client.post(
                SCORES_URL, {"nickname": name, "score": 80}, content_type="application/json"
            )
            self.assertEqual(response.status_code, 201)
            self.assertEqual(response.json()["nickname"], expected)
            self.assertEqual(Score.objects.get(nickname=expected, player=None).score, 80)
        self.assertEqual(Score.objects.get(player__legacy_nickname=maximum).score, 10)
        backfill.backfill(apps, connection.alias, automatic=True)
        self.assertEqual(Score.objects.get(player__legacy_nickname=maximum).score, 80)
        self.assertEqual(Score.objects.get(player__legacy_nickname=truncated).score, 20)
        self.assertEqual(ScoreAttempt.objects.get(player__legacy_nickname="Player2").score, 30)
        self.assertEqual(ScoreAttempt.objects.get(player__legacy_nickname="Player3").score, 50)
        for name in ("Player5", "Player6"):
            self.assertEqual(ScoreAttempt.objects.get(player__legacy_nickname=name).score, 80)

    def test_auto_name_uses_last_valid_number_before_filling_gaps(self):
        Score.objects.create(nickname="Player" + "9" * 25 + "8", score=10)
        for expected in ("Player" + "9" * 26, "Player1"):
            response = self.client.post(SCORES_URL, {"score": 80}, content_type="application/json")
            self.assertEqual(response.status_code, 201)
            self.assertEqual(response.json()["nickname"], expected)
            self.assertTrue(ScoreAttempt.objects.filter(nickname=expected).exists())

    def test_deferred_work_retries_collisions_and_commits_only_completed_batches(self):
        Player.objects.create(public_tag="TAG001")
        for name in ("First", "Next"):
            ScoreAttempt.objects.create(nickname=name, score=1)
        with patch.object(backfill, "AUTO_ROW_LIMIT", 1):
            self.assertEqual(backfill.backfill(apps, connection.alias, automatic=True), {"deferred": True})
        self.assertFalse(Player.objects.filter(is_legacy=True).exists())
        with patch.object(backfill, "_tag", side_effect=["TAG001", "TAG002", RuntimeError("stop")]):
            with self.assertRaisesMessage(RuntimeError, "stop"):
                self.command()
        self.assertEqual(ScoreAttempt.objects.get(player=None).nickname, "Next")
        self.assertEqual(self.command(), "players_created=1 attempts_linked=1 bests_changed=0")
        self.assertEqual(self.command(), self.unchanged)
        with self.assertRaises(CommandError):
            self.command(0)


class ScoreSubmissionTests(TestCase):
    def submit_score(self, nickname, score, **fields):
        return self.client.post(
            SCORES_URL,
            {"nickname": nickname, "score": score, **fields},
            content_type="application/json",
        )

    def test_creates_best_score_and_attempt(self):
        response = self.submit_score("Slime", "120", play_seconds="31.5")

        self.assertEqual(response.status_code, 201)
        self.assertEqual(
            response.json(), {"nickname": "Slime", "score": 120, "status": "created"}
        )
        best = Score.objects.get()
        self.assertEqual((best.nickname, best.score), ("Slime", 120))
        attempt = ScoreAttempt.objects.get()
        self.assertEqual(
            (attempt.nickname, attempt.score, attempt.play_seconds), ("Slime", 120, 31.5)
        )

    def test_higher_score_updates_best_and_activity(self):
        with patch("django.utils.timezone.now", return_value=NOW - timedelta(days=1)):
            best = Score.objects.create(nickname="Slime", score=100)
        with patch("django.utils.timezone.now", return_value=NOW):
            response = self.submit_score("Slime", 150)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(), {"nickname": "Slime", "score": 150, "status": "updated"}
        )
        self.assertEqual(Score.objects.count(), 1)
        best.refresh_from_db()
        self.assertEqual((best.score, best.last_played_at), (150, NOW))
        self.assertEqual(ScoreAttempt.objects.get(nickname="Slime").score, 150)

    def test_duplicate_best_score_rows_update_only_the_highest_and_most_recent(self):
        lower_time = NOW - timedelta(days=1)
        newer_best_time = NOW - timedelta(days=2)
        older_best_time = NOW - timedelta(days=3)
        with patch("django.utils.timezone.now", return_value=lower_time):
            lower = Score.objects.create(nickname="Slime", score=80)
        with patch("django.utils.timezone.now", return_value=newer_best_time):
            newer_best = Score.objects.create(nickname="Slime", score=100)
        with patch("django.utils.timezone.now", return_value=older_best_time):
            older_best = Score.objects.create(nickname="Slime", score=100)

        with patch("django.utils.timezone.now", return_value=NOW):
            response = self.submit_score("Slime", 150)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(), {"nickname": "Slime", "score": 150, "status": "updated"}
        )
        self.assertEqual(
            {
                row.pk: (row.score, row.last_played_at)
                for row in Score.objects.filter(nickname="Slime")
            },
            {
                lower.pk: (80, lower_time),
                newer_best.pk: (150, NOW),
                older_best.pk: (100, older_best_time),
            },
        )

    def test_equal_and_lower_scores_keep_best_but_record_attempt_and_activity(self):
        with patch("django.utils.timezone.now", return_value=NOW - timedelta(days=1)):
            best = Score.objects.create(nickname="Slime", score=150)

        for submitted_score, played_at in [(150, NOW), (80, NOW + timedelta(minutes=1))]:
            with self.subTest(score=submitted_score):
                with patch("django.utils.timezone.now", return_value=played_at):
                    response = self.submit_score("Slime", submitted_score)

                self.assertEqual(response.status_code, 200)
                self.assertEqual(
                    response.json(), {"nickname": "Slime", "score": 150, "status": "kept"}
                )
                best.refresh_from_db()
                self.assertEqual((best.score, best.last_played_at), (150, played_at))

        self.assertEqual(Score.objects.count(), 1)
        attempts = ScoreAttempt.objects.order_by("played_at").values_list("nickname", "score")
        self.assertEqual(list(attempts), [("Slime", 150), ("Slime", 80)])

    def test_strips_nickname_before_matching_existing_score(self):
        Score.objects.create(nickname="Green Slime", score=100)

        response = self.submit_score(" \tGreen Slime \n", 200)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {"nickname": "Green Slime", "score": 200, "status": "updated"},
        )
        self.assertEqual(Score.objects.get().nickname, "Green Slime")
        self.assertEqual(ScoreAttempt.objects.get().nickname, "Green Slime")

    def test_invalid_score_and_time_are_saved_as_zero_and_null(self):
        response = self.submit_score("Slime", "invalid score", play_seconds="invalid time")

        self.assertEqual(response.status_code, 201)
        self.assertEqual(
            response.json(), {"nickname": "Slime", "score": 0, "status": "created"}
        )
        self.assertEqual(Score.objects.get().score, 0)
        attempt = ScoreAttempt.objects.get()
        self.assertEqual(attempt.score, 0)
        self.assertIsNone(attempt.play_seconds)

    def test_negative_score_and_time_are_clamped_to_zero(self):
        response = self.submit_score("Slime", -5, play_seconds=-1)

        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()["score"], 0)
        self.assertEqual(Score.objects.get().score, 0)
        attempt = ScoreAttempt.objects.get()
        self.assertEqual((attempt.score, attempt.play_seconds), (0, 0.0))

    def test_omitted_score_and_time_default_to_zero_and_null(self):
        response = self.client.post(
            SCORES_URL, {"nickname": "Slime"}, content_type="application/json"
        )

        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()["score"], 0)
        self.assertEqual(Score.objects.get().score, 0)
        attempt = ScoreAttempt.objects.get()
        self.assertEqual((attempt.score, attempt.play_seconds), (0, None))

    def test_blank_and_player_nicknames_get_sequential_auto_names(self):
        response = self.submit_score("", 10)
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()["nickname"], "Player1")

        Score.objects.create(nickname="Player9", score=30)
        Score.objects.create(nickname="Player10", score=20)
        Score.objects.create(nickname="Player99suffix", score=90)
        ScoreAttempt.objects.create(nickname="Player50", score=50)

        response = self.submit_score("Player", 10)
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()["nickname"], "Player11")
        self.assertEqual(
            set(ScoreAttempt.objects.values_list("nickname", flat=True)),
            {"Player1", "Player11", "Player50"},
        )
        self.assertTrue(Score.objects.filter(nickname="Player11").exists())

    def test_player_auto_name_matches_exact_case_after_stripping(self):
        for nickname, expected in ((" Player ", "Player1"), ("player", "player")):
            with self.subTest(nickname=nickname):
                response = self.submit_score(nickname, 10)

                self.assertEqual(response.status_code, 201)
                self.assertEqual(response.json()["nickname"], expected)

        self.assertCountEqual(
            Score.objects.values_list("nickname", flat=True), ["Player1", "player"]
        )
        self.assertCountEqual(
            ScoreAttempt.objects.values_list("nickname", flat=True), ["Player1", "player"]
        )

    def test_nickname_accepts_minimum_and_maximum_lengths(self):
        for nickname in ("가나", "ab", "가" + "a" * 19, "b" * 32):
            with self.subTest(nickname=nickname):
                response = self.submit_score(nickname, 10)

                self.assertEqual(response.status_code, 201)
                self.assertEqual(response.json()["nickname"], nickname)

    def test_nickname_rejects_lengths_outside_bounds_without_saving(self):
        for nickname in (" 가 ", "a", "가" + "a" * 20, "b" * 33):
            with self.subTest(nickname=nickname):
                response = self.submit_score(nickname, 10)

                self.assertEqual(response.status_code, 400)
                self.assertIn("detail", response.json())

        self.assertFalse(Score.objects.exists())
        self.assertFalse(ScoreAttempt.objects.exists())


class ScoreLeaderboardTests(TestCase):
    def create_attempt(self, nickname, score, *, days_ago=0, play_seconds=None):
        with patch("django.utils.timezone.now", return_value=NOW - timedelta(days=days_ago)):
            ScoreAttempt.objects.create(
                nickname=nickname, score=score, play_seconds=play_seconds
            )

    def get_leaderboard(self, **params):
        with patch("django.utils.timezone.now", return_value=NOW):
            response = self.client.get(SCORES_URL, params)

        self.assertEqual(response.status_code, 200)
        return response.json()

    def test_defaults_to_top_ten_within_thirty_days(self):
        self.create_attempt("Too old", 1000, days_ago=31)
        for score in range(11):
            self.create_attempt(f"Slime {score}", score, days_ago=30)

        expected = [
            {"nickname": f"Slime {score}", "score": score, "play_seconds": None}
            for score in range(10, 0, -1)
        ]
        for params in ({}, {"limit": "abc"}):
            with self.subTest(**params):
                self.assertEqual(self.get_leaderboard(**params), expected)

    def test_unknown_period_falls_back_to_thirty_days(self):
        self.create_attempt("Outside", 200, days_ago=31)
        self.create_attempt("Inside", 100, days_ago=30)

        self.assertEqual(
            self.get_leaderboard(period="unknown"),
            [{"nickname": "Inside", "score": 100, "play_seconds": None}],
        )

    def test_seven_day_period_includes_boundary_and_accepts_uppercase(self):
        self.create_attempt("Outside", 200, days_ago=8)
        self.create_attempt("Inside", 100, days_ago=7)

        for period in ("7d", "7D"):
            with self.subTest(period=period):
                self.assertEqual(
                    self.get_leaderboard(period=period),
                    [{"nickname": "Inside", "score": 100, "play_seconds": None}],
                )

    def test_one_year_period_includes_365_days_and_excludes_366_days(self):
        self.create_attempt("Outside", 200, days_ago=366)
        self.create_attempt("Inside", 100, days_ago=365)

        self.assertEqual(
            self.get_leaderboard(period="1y"),
            [{"nickname": "Inside", "score": 100, "play_seconds": None}],
        )

    def test_limit_is_capped_at_one_hundred(self):
        with patch("django.utils.timezone.now", return_value=NOW):
            ScoreAttempt.objects.bulk_create(
                [ScoreAttempt(nickname=f"Slime {score}", score=score) for score in range(101)]
            )

        rows = self.get_leaderboard(limit=101)

        self.assertEqual([row["score"] for row in rows], list(range(100, 0, -1)))

    def test_equal_scores_rank_most_recent_attempt_first(self):
        self.create_attempt("Later", 100, days_ago=1)
        self.create_attempt("Earlier", 100, days_ago=2)

        rows = self.get_leaderboard()

        self.assertEqual([row["nickname"] for row in rows], ["Later", "Earlier"])

    def test_duplicate_nicknames_keep_the_highest_ranked_attempt(self):
        self.create_attempt("Slime", 120, play_seconds=15.0)
        self.create_attempt("Slime", 150, days_ago=1, play_seconds=25.0)
        self.create_attempt("Slime", 150, days_ago=2, play_seconds=30.0)
        self.create_attempt("Green", 100, play_seconds=20.0)

        self.assertEqual(
            self.get_leaderboard(limit=2),
            [
                {"nickname": "Slime", "score": 150, "play_seconds": 25.0},
                {"nickname": "Green", "score": 100, "play_seconds": 20.0},
            ],
        )

    def test_non_positive_limit_currently_returns_first_result_when_available(self):
        self.assertEqual(self.get_leaderboard(limit=0), [])
        self.create_attempt("Slime", 150)
        self.create_attempt("Green", 100)

        for limit in (0, -1):
            with self.subTest(limit=limit):
                self.assertEqual(
                    self.get_leaderboard(limit=limit),
                    [{"nickname": "Slime", "score": 150, "play_seconds": None}],
                )


RUNS_URL = "/api/scores/runs/"
PLAYLOGS_URL = "/api/playlogs/"
FRONTEND_ORIGIN = "https://front.ranking.test"


def submission_url(run_id):
    return f"{RUNS_URL}{run_id}/submit/"


def score_submission(run_id, score=120, /, **fields):
    seconds = fields.get("play_seconds", 30.5)
    minutes = int(seconds // 60) if type(seconds) in (int, float) and 0 <= seconds <= 21605 else 0
    return {
        "run_id": str(run_id),
        "score": score,
        "base_score": score,
        "play_seconds": 30.5,
        "is_clear": False,
        "client_version": "0.9.6",
        "playlog": {
            "started_at": NOW.isoformat(),
            "contact_hits": 1, "projectile_hits": 2,
            "shooter_contact_hits": 0, "shooter_projectile_hits": 1,
            "kills_total": 10,
            "snapshots": [{"t_sec": 60 * i, "kills": 5} for i in range(1, min(minutes, 120) + 1)],
        },
        **fields,
    }


def create_device(player, *, expired=False):
    secret = token_urlsafe(32)
    now = django_timezone.now()
    credential = PlayerCredential.objects.create(
        player=player, secret_hash=hash_secret(secret), last_used_at=now,
        expires_at=now + (timedelta(days=-1) if expired else timedelta(days=180)),
    )
    return credential, f"{credential.pk}.{secret}"


def create_run(credential, *, expired=False, age=60):
    start = django_timezone.now() - timedelta(seconds=21601 if expired else age)
    return ScoreRun.objects.create(
        player=credential.player,
        credential=credential,
        issued_at=start,
        expires_at=start + timedelta(hours=6),
    )


RUN_API_SETTINGS = dict(
    CSRF_TRUSTED_ORIGINS=[FRONTEND_ORIGIN],
    SCORES_NEW_PATH_ENABLED=True,
    SCORES_LEGACY_WRITES=True,
    SCORES_WRITES_PAUSED=False,
    SCORES_MIN_CLIENT_VERSION="0.0.0",
    SCORE_BASE_ALLOWANCE=10000,
    SCORE_MAX_PER_SECOND=4000,
    SCORE_CLEAR_TIME_SEC=900,
    SCORE_CLOCK_TOLERANCE_SEC=5,
    CACHES={
        "default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"},
        "player_throttles": {
            "BACKEND": "django.core.cache.backends.locmem.LocMemCache",
            "LOCATION": "score-run-tests",
        },
    },
)


class ScoreRunApiMixin:
    def setUp(self):
        caches["player_throttles"].clear()
        self.player = Player.objects.create(public_tag="SCORE1", display_name="Slime")
        self.credential, self.cookie = create_device(self.player)
        self.browser = Client(enforce_csrf_checks=True, HTTP_ORIGIN=FRONTEND_ORIGIN)
        self.csrf = self.browser.get("/api/players/csrf/", secure=True).json()["csrf_token"]
        self.browser.cookies[CREDENTIAL_COOKIE] = self.cookie

    def post(self, path, payload, **headers):
        return self.browser.post(
            path,
            payload,
            content_type="application/json",
            secure=True,
            **headers,
        )

    def submit(self, run, payload=None):
        return self.post(
            submission_url(run.pk),
            score_submission(run.pk) if payload is None else payload,
            HTTP_X_CSRFTOKEN=self.csrf,
        )


@override_settings(**RUN_API_SETTINGS)
class ScoreRunApiTests(ScoreRunApiMixin, TestCase):
    def test_recovery_advertises_the_actual_path_and_respects_pause_after_backfill(self):
        Score.objects.create(nickname="Player1", score=10)
        backfill.backfill(apps, connection.alias)
        for enabled in (False, True):
            with self.settings(SCORES_NEW_PATH_ENABLED=enabled, SCORES_LEGACY_WRITES=False):
                for paused in (False, True):
                    with self.settings(SCORES_WRITES_PAUSED=paused):
                        csrf = self.browser.get("/api/players/csrf/", secure=True)
                        self.assertIs(csrf.json()["scores_new_path_enabled"], enabled)
                        self.assertIn("no-store", csrf["Cache-Control"])
                        run = self.post(RUNS_URL, {}, HTTP_X_CSRFTOKEN=csrf.json()["csrf_token"])
                        self.assertEqual(run.status_code, 503 if paused else (201 if enabled else 404))
                        for path in (SCORES_URL, PLAYLOGS_URL):
                            response = self.post(path, {})
                            expected = (503, "writes_paused") if paused else (410, "legacy_closed")
                            self.assertEqual((response.status_code, response.json()["code"]), expected)
        self.assertEqual(ScoreRun.objects.count(), 1)
        self.assertEqual(Score.objects.get().score, 10)
        self.assertFalse(ScoreAttempt.objects.exists())
        self.assertFalse(PlayLog.objects.exists())

    def test_run_issuance_stores_owning_device_and_six_hour_expiry(self):
        before = django_timezone.now()
        response = self.post(RUNS_URL, {}, HTTP_X_CSRFTOKEN=self.csrf)

        self.assertEqual(response.status_code, 201)
        run = ScoreRun.objects.get()
        self.assertEqual(response.json()["run_id"], str(run.pk))
        self.assertEqual(response.json()["expires_at"], run.expires_at.isoformat().replace("+00:00", "Z"))
        self.assertEqual((run.player_id, run.credential_id), (self.player.pk, self.credential.pk))
        self.assertEqual(run.status, ScoreRun.Status.ISSUED)
        self.assertGreaterEqual(run.issued_at, before)
        self.assertEqual(run.expires_at - run.issued_at, timedelta(hours=6))
        self.assertFalse(ScoreAttempt.objects.exists())

    def test_new_paths_gate_flags_then_csrf_then_credentials_without_fallback(self):
        run = create_run(self.credential)
        _, expired_cookie = create_device(self.player, expired=True)
        cookies = {
            "credential_missing": None,
            "credential_invalid": f"{self.credential.pk}.{'!' * 43}",
            "credential_expired": expired_cookie,
            None: self.cookie,
        }
        for path, payload in ((RUNS_URL, {}), (submission_url(run.pk), score_submission(run.pk))):
            for legacy in (False, True):
                for enabled in (False, True):
                    with self.settings(SCORES_LEGACY_WRITES=legacy, SCORES_NEW_PATH_ENABLED=enabled):
                        for token in (None, "A" * 64, self.csrf):
                            for auth_error, cookie in cookies.items():
                                caches["player_throttles"].clear()
                                if cookie is None:
                                    self.browser.cookies.pop(CREDENTIAL_COOKIE, None)
                                else:
                                    self.browser.cookies[CREDENTIAL_COOKIE] = cookie
                                headers = {} if token is None else {"HTTP_X_CSRFTOKEN": token}
                                with self.subTest(
                                    path=path, legacy=legacy, enabled=enabled,
                                    token=token == self.csrf, auth_error=auth_error,
                                ):
                                    response = self.post(path, payload, **headers)
                                    if not enabled:
                                        expected = 404, "not_found"
                                    elif token != self.csrf:
                                        expected = 403, "csrf_failed"
                                    elif auth_error:
                                        expected = 401, auth_error
                                        self.assertEqual(response["WWW-Authenticate"], "Player")
                                    else:
                                        expected = 201, None
                                    self.assertEqual((response.status_code, response.json().get("code")), expected)

        self.assertEqual(ScoreRun.objects.count(), 3)
        self.assertEqual(ScoreAttempt.objects.get().run_id, run.pk)
        self.assertEqual(Score.objects.get().player_id, self.player.pk)

    def test_legacy_score_submission_ignores_cookie_csrf_and_run_fields(self):
        run = create_run(self.credential)
        new_best = Score.objects.create(player=self.player, nickname="Slime", score=40)
        for enabled in (False, True):
            with self.settings(SCORES_NEW_PATH_ENABLED=enabled):
                response = self.post(SCORES_URL, {"nickname": "Slime", "score": 75, "run_id": str(run.pk)})
            self.assertIn(response.status_code, (200, 201))
        self.browser.cookies.pop(CREDENTIAL_COOKIE)
        self.assertEqual(self.post(SCORES_URL, {"nickname": "Other legacy", "score": 10}).status_code, 201)

        new_best.refresh_from_db()
        run.refresh_from_db()
        self.assertEqual(new_best.score, 40)
        self.assertEqual(run.status, ScoreRun.Status.ISSUED)
        self.assertEqual(Score.objects.get(nickname="Slime", player__isnull=True).score, 75)
        self.assertEqual(
            ScoreAttempt.objects.filter(run__isnull=True, player__isnull=True, status="accepted").count(),
            3,
        )

    def test_legacy_paths_ignore_session_player_and_csrf_under_both_feature_flags(self):
        self.browser.force_login(get_user_model().objects.create_user(username="legacy-session"))
        paths = (
            (SCORES_URL, {"nickname": "Legacy", "score": 10}),
            (PLAYLOGS_URL, {"anonymous_id": "anon", "run_id": "old"}),
        )
        for enabled in (False, True):
            for legacy in (False, True):
                with self.settings(SCORES_NEW_PATH_ENABLED=enabled, SCORES_LEGACY_WRITES=legacy):
                    for cookie in (None, "invalid", self.cookie):
                        self.browser.cookies.pop(CREDENTIAL_COOKIE, None)
                        if cookie:
                            self.browser.cookies[CREDENTIAL_COOKIE] = cookie
                        for token in (None, "A" * 64, self.csrf):
                            headers = {} if token is None else {"HTTP_X_CSRFTOKEN": token}
                            for path, payload in paths:
                                with self.subTest(path=path, enabled=enabled, legacy=legacy):
                                    response = self.post(path, payload, **headers)
                                    if legacy:
                                        self.assertIn(response.status_code, (200, 201))
                                    else:
                                        self.assertEqual(response.status_code, 410)
                                        self.assertEqual(response.json(), {"code": "legacy_closed"})
                                    self.assertNotIn(CREDENTIAL_COOKIE, response.cookies)
        self.assertEqual(ScoreAttempt.objects.count(), 18)
        self.assertIsNone(Score.objects.get().player_id)
        self.assertIsNone(PlayLog.objects.get().score_run_id)

    @override_settings(SCORES_LEGACY_WRITES=False)
    def test_legacy_write_flag_closes_only_legacy_paths(self):
        for path in (SCORES_URL, PLAYLOGS_URL):
            response = self.post(path, b"{")
            self.assertEqual(response.status_code, 410)
            self.assertEqual(response.json(), {"code": "legacy_closed"})
        self.assertEqual(self.post(RUNS_URL, {}, HTTP_X_CSRFTOKEN=self.csrf).status_code, 201)
        expired = self.submit(create_run(self.credential, expired=True))
        self.assertEqual((expired.status_code, expired.json()["code"]), (410, "run_expired"))
        self.assertFalse(ScoreAttempt.objects.exists())
        self.assertFalse(PlayLog.objects.exists())
        flagged, body = self.make_flagged()
        self.assertEqual(self.submit(flagged, body).json(), flagged.receipt_body)
        self.assertEqual(self.client.get(SCORES_URL).json(), [])

    @override_settings(SCORES_WRITES_PAUSED=True, SCORES_LEGACY_WRITES=False, SCORES_NEW_PATH_ENABLED=False)
    def test_pause_has_priority_for_ranking_writes_and_keeps_reads(self):
        run = create_run(self.credential)
        previous_use = django_timezone.now() - timedelta(days=2)
        PlayerCredential.objects.update(last_used_at=previous_use)
        for path in (SCORES_URL, PLAYLOGS_URL, "/api/players/", RUNS_URL, submission_url(run.pk)):
            with self.subTest(path=path):
                response = self.post(path, {})
                self.assertEqual(response.status_code, 503)
                self.assertEqual(response.json(), {"code": "writes_paused"})
        rename = self.browser.patch("/api/players/me/", {}, content_type="application/json", secure=True)
        self.assertEqual(rename.status_code, 503)
        self.assertEqual(rename.json(), {"code": "writes_paused"})
        revoke = self.browser.delete("/api/players/me/credential", secure=True, HTTP_X_CSRFTOKEN=self.csrf)
        self.assertEqual((revoke.status_code, revoke.json()), (503, {"code": "writes_paused"}))
        self.assertEqual(self.browser.get(SCORES_URL, secure=True).status_code, 200)
        me = self.browser.get("/api/players/me/", secure=True)
        self.assertEqual(me.status_code, 200)
        self.assertNotIn(CREDENTIAL_COOKIE, me.cookies)
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.last_used_at, previous_use)
        self.assertIsNone(self.credential.revoked_at)
        self.assertEqual(ScoreRun.objects.get().status, ScoreRun.Status.ISSUED)
        self.assertFalse(ScoreAttempt.objects.exists())
        self.assertFalse(PlayLog.objects.exists())

    def test_untrusted_origin_cannot_issue_or_submit_even_with_valid_cookie_and_token(self):
        run = create_run(self.credential)
        for path, payload in ((RUNS_URL, {}), (submission_url(run.pk), score_submission(run.pk))):
            response = self.post(
                path, payload, HTTP_X_CSRFTOKEN=self.csrf, HTTP_ORIGIN="https://outside.ranking.test"
            )
            self.assertEqual(response.status_code, 403)
            self.assertEqual(response.json(), {"code": "csrf_failed"})
        self.assertEqual(ScoreRun.objects.get().status, ScoreRun.Status.ISSUED)
        self.assertFalse(ScoreAttempt.objects.exists())

    def test_invalid_submission_shapes_do_not_consume_the_run(self):
        run = create_run(self.credential)
        for changes in (
            {"run_id": str(uuid4())}, {"run_id": None}, {"score": "120"}, {"score": True},
            {"score": 3.0}, {"score": -1}, {"score": 2**31}, {"base_score": 2**31},
            {"base_score": "120"}, {"is_clear": 0}, {"play_seconds": -1}, {"play_seconds": True},
            {"play_seconds": "1.5"}, {"play_seconds": float("inf")}, {"play_seconds": float("nan")},
            {"play_seconds": 10**309}, {"client_version": "broken"},
        ):
            with self.subTest(changes=changes):
                caches["player_throttles"].clear()
                response = self.submit(run, score_submission(run.pk, **changes))
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json(), {"code": "invalid_body"})
        raw = json.dumps(score_submission(run.pk)).encode()
        oversized = raw.ljust(MAX_SUBMISSION_BYTES + 1, b" ")
        for body in (b"{", b"[]", b"{}", oversized):
            with self.subTest(body_length=len(body)):
                caches["player_throttles"].clear()
                response = self.submit(run, body)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json(), {"code": "invalid_body"})
        run.refresh_from_db()
        self.assertEqual(run.status, ScoreRun.Status.ISSUED)
        self.assertIsNone(run.receipt_body)
        self.assertFalse(ScoreAttempt.objects.exists())
        self.assertFalse(Score.objects.exists())
        self.assertEqual(self.submit(run, raw.ljust(MAX_SUBMISSION_BYTES, b" ")).status_code, 201)

    @override_settings(SCORES_MIN_CLIENT_VERSION="0.9.9")
    def test_minimum_client_version_uses_numeric_order_without_consuming_outdated_submissions(self):
        run = create_run(self.credential)
        old_version = self.submit(run, score_submission(run.pk, client_version="0.9.8"))
        self.assertEqual((old_version.status_code, old_version.json()), (400, {"code": "client_outdated"}))
        self.assertEqual(self.submit(run, score_submission(run.pk, client_version="0.9.10")).status_code, 201)
        self.assertEqual(ScoreRun.objects.get().client_version, "0.9.10")

    def test_absent_and_foreign_run_return_the_same_404(self):
        other = Player.objects.create(public_tag="SCORE2")
        credential, _ = create_device(other)
        foreign_run = create_run(credential)
        for run_id in (uuid4(), foreign_run.pk):
            response = self.post(
                submission_url(run_id), score_submission(run_id), HTTP_X_CSRFTOKEN=self.csrf
            )
            self.assertEqual((response.status_code, response.json()), (404, {"code": "run_not_found"}))
        self.assertEqual(ScoreRun.objects.get().status, ScoreRun.Status.ISSUED)
        self.assertFalse(ScoreAttempt.objects.exists())

    def test_expired_run_persists_410_receipt_and_never_creates_a_score(self):
        run = create_run(self.credential, expired=True)
        expired = self.submit(run)
        self.assertEqual(expired.status_code, 410)
        self.assertEqual(expired.json()["code"], "run_expired")
        self.assertEqual(expired.json()["run_status"], "rejected")
        self.assertIsNone(expired.json()["status"])
        run.refresh_from_db()
        self.assertEqual(run.status, ScoreRun.Status.REJECTED)
        self.assertEqual(run.reason_code, "expired")
        self.assertEqual(run.receipt_status, 410)
        self.assertEqual(run.receipt_body, expired.json())
        self.assertEqual(self.submit(run).json(), expired.json())
        self.assertEqual(self.submit(run).status_code, 410)
        self.assertEqual(self.submit(run, score_submission(run.pk, 100)).status_code, 409)
        self.assertFalse(Score.objects.exists())
        self.assertFalse(ScoreAttempt.objects.exists())

    def test_replay_after_response_loss_returns_original_receipt_and_keeps_playlog(self):
        run = create_run(self.credential)
        payload = score_submission(run.pk)
        first = self.submit(run, payload)
        expected = {
            "player_id": str(self.player.pk), "public_tag": "SCORE1", "nickname": "Slime",
            "display_name": "Slime", "score": 120, "status": "created", "run_status": "accepted",
        }
        self.assertEqual((first.status_code, first.json()), (201, expected))
        run.refresh_from_db()
        self.assertEqual((run.receipt_status, run.receipt_body), (201, expected))
        canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"))
        self.assertEqual(run.request_digest, sha256(canonical.encode()).hexdigest())
        attempt = ScoreAttempt.objects.get()
        best = Score.objects.get()
        self.assertEqual((attempt.player_id, attempt.run_id, attempt.status), (self.player.pk, run.pk, "accepted"))
        self.assertEqual((attempt.nickname, attempt.score, attempt.play_seconds), ("Slime", 120, 30.5))
        self.assertEqual((best.player_id, best.nickname, best.score), (self.player.pk, "Slime", 120))

        higher = create_run(self.credential)
        updated = self.submit(higher, score_submission(higher.pk, 300))
        self.assertEqual((updated.status_code, updated.json()["status"]), (200, "updated"))
        changed_order = dict(reversed(list(payload.items())))
        changed_order["playlog"] = dict(reversed(list(payload["playlog"].items())))
        replay = self.submit(run, changed_order)
        self.assertEqual((replay.status_code, replay.json()), (201, expected))
        self.assertEqual(self.submit(run, score_submission(run.pk, 121)).status_code, 409)
        self.assertEqual(PlayLog.objects.count(), 2)
        self.assertEqual(ScoreAttempt.objects.count(), 2)

    def test_kept_score_updates_activity_but_keeps_the_best_and_captures_current_name(self):
        best = Score.objects.create(player=self.player, nickname="Old", score=250)
        before = best.last_played_at
        Player.objects.filter(pk=self.player.pk).update(display_name="New Slime")
        run = create_run(self.credential)

        response = self.submit(run, score_submission(run.pk, 80))

        self.assertEqual(response.status_code, 200)
        self.assertEqual((response.json()["status"], response.json()["score"]), ("kept", 250))
        self.assertEqual(response.json()["nickname"], "New Slime")
        self.assertEqual(ScoreAttempt.objects.get().nickname, "New Slime")
        best.refresh_from_db()
        self.assertEqual(best.score, 250)
        self.assertGreaterEqual(best.last_played_at, before)

    def test_replay_reports_current_run_status_and_preserves_other_receipt_fields(self):
        run = create_run(self.credential)
        first = self.submit(run)
        ScoreRun.objects.filter(pk=run.pk).update(status=ScoreRun.Status.REJECTED, reason_code="manual")

        replay = self.submit(run)

        self.assertEqual((replay.status_code, replay.json()), (201, {**first.json(), "run_status": "rejected"}))
        run.refresh_from_db()
        self.assertEqual(run.reason_code, "manual")
        self.assertEqual(run.receipt_body, first.json())

    def test_replay_keeps_receipt_after_minimum_client_version_increases(self):
        run = create_run(self.credential)
        first = self.submit(run)

        with self.settings(SCORES_MIN_CLIENT_VERSION="1.0.0"):
            replay = self.submit(run)
            outdated = self.submit(create_run(self.credential))

        self.assertEqual((replay.status_code, replay.json()), (201, first.json()))
        self.assertEqual((outdated.status_code, outdated.json()), (400, {"code": "client_outdated"}))

    def test_invalid_minimum_version_only_blocks_new_owned_submissions(self):
        run = create_run(self.credential)
        first = self.submit(run)
        self.assertEqual(first.status_code, 201)
        other, _ = create_device(Player.objects.create(public_tag="SCORE2"))
        foreign = create_run(other)
        fresh = create_run(self.credential)

        with self.settings(SCORES_MIN_CLIENT_VERSION="broken"):
            with self.subTest("replay"):
                replay = self.submit(run)
                self.assertEqual((replay.status_code, replay.json()), (201, first.json()))
            with self.subTest("conflict"):
                conflict = self.submit(run, score_submission(run.pk, 121))
                self.assertEqual((conflict.status_code, conflict.json()), (409, {"code": "run_already_submitted"}))
            for run_id in (foreign.pk, uuid4()):
                with self.subTest(run_id=run_id):
                    response = self.post(
                        submission_url(run_id), score_submission(run_id), HTTP_X_CSRFTOKEN=self.csrf
                    )
                    self.assertEqual((response.status_code, response.json()), (404, {"code": "run_not_found"}))
            with self.assertRaisesMessage(ImproperlyConfigured, "SCORES_MIN_CLIENT_VERSION"):
                self.submit(fresh)

        fresh.refresh_from_db()
        self.assertEqual(fresh.status, ScoreRun.Status.ISSUED)
        self.assertIsNone(fresh.receipt_body)
        self.assertEqual(ScoreAttempt.objects.get().run_id, run.pk)

    def test_clear_rounding_and_minimum_duration(self):
        for base, score, seconds, valid in (
            (822, 1233, 899, True), (3, 5, 900, True), (823, 1235, 900, True),
            (823, 1234, 900, False), (822, 1233, 898.99, False),
        ):
            with self.subTest(base=base, score=score, seconds=seconds):
                run = create_run(self.credential, age=900)
                response = self.submit(run, score_submission(
                    run.pk, score, base_score=base, play_seconds=seconds, is_clear=True
                ))
                run.refresh_from_db()
                if valid:
                    self.assertIn(response.status_code, (200, 201))
                    self.assertEqual(run.status, "accepted")
                    self.assertEqual(ScoreAttempt.objects.get(run=run).score, score)
                else:
                    self.assertEqual((response.status_code, response.json()["code"]), (422, "clear_mismatch"))
                    self.assertEqual(run.evidence["expected_score"], (3 * base + 1) // 2)
                    self.assertEqual(run.evidence["minimum_clear_seconds"], 899)
                    self.assertFalse(ScoreAttempt.objects.filter(run=run).exists())

    def test_rejection_precedence_and_replay(self):
        run = create_run(self.credential)
        body = score_submission(run.pk, 1000000, base_score=1, play_seconds=900)
        first = self.submit(run, body)
        replay = self.submit(run, body)
        self.assertEqual((first.status_code, first.json()["code"]), (422, "clear_mismatch"))
        self.assertEqual((replay.status_code, replay.json()), (422, first.json()))
        self.assertIsNone(first.json()["status"])
        self.assertEqual(self.submit(run).status_code, 409)
        expired = create_run(self.credential, expired=True)
        rejected = self.submit(expired, {**body, "run_id": str(expired.pk)})
        self.assertEqual((rejected.status_code, rejected.json()["code"]), (410, "run_expired"))
        self.assertFalse(Score.objects.exists())
        self.assertFalse(ScoreAttempt.objects.exists())

    def test_wall_clock_boundary_and_large_finite_duration(self):
        now = django_timezone.now()
        with patch("django.utils.timezone.now", return_value=now):
            for seconds in (55, 65, 65.000001, 1e308):
                with self.subTest(seconds=seconds):
                    run = create_run(self.credential, age=60)
                    response = self.submit(run, score_submission(run.pk, play_seconds=seconds))
                    if seconds <= 65:
                        self.assertIn(response.status_code, (200, 201))
                    else:
                        self.assertEqual(response.status_code, 422)
                        self.assertEqual(response.json()["code"], "time_exceeds_wall_clock")
                        run.refresh_from_db()
                        self.assertEqual(run.evidence["tolerance_seconds"], 5)
                        self.assertEqual(run.evidence["elapsed_seconds"], 60)
                        self.assertFalse(ScoreAttempt.objects.filter(run=run).exists())

    @override_settings(SCORE_BASE_ALLOWANCE=10, SCORE_MAX_PER_SECOND=2)
    def test_cap_uses_base_score_including_clear_and_fractional_seconds(self):
        run = create_run(self.credential, age=910)
        ok = self.submit(run, score_submission(run.pk, 2715, base_score=1810, play_seconds=900, is_clear=True))
        self.assertEqual(ok.status_code, 201)
        before = Score.objects.values().get()
        for score, expected in ((71, "accepted"), (72, "flagged")):
            current = create_run(self.credential)
            response = self.submit(current, score_submission(current.pk, score))
            self.assertEqual(response.json()["run_status"], expected)
        self.assertEqual(Score.objects.get().score, before["score"])
        self.assertEqual(ScoreRun.objects.get(status="flagged").evidence["score_cap"], 71)

    def make_flagged(self):
        run = create_run(self.credential)
        body = score_submission(run.pk, 1000000)
        response = self.submit(run, body)
        run.refresh_from_db()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["code"], "score_above_cap")
        self.assertEqual(response.json()["run_status"], "flagged")
        self.assertIsNone(response.json()["status"])
        self.assertEqual(run.reason_code, "score_above_cap")
        self.assertEqual(run.evidence["score_cap"], 132000)
        self.assertEqual(ScoreAttempt.objects.get(run=run).status, "flagged")
        return run, body

    def review_via_admin(self, run, action, *others):
        reviewer = get_user_model().objects.create_superuser(username="reviewer")
        self.client.force_login(reviewer)
        result = self.client.post("/admin/scores/scorerun/", {
            "action": action, "_selected_action": [str(item.pk) for item in (run, *others)]
        })
        self.assertEqual(result.status_code, 302)
        return reviewer

    def test_manual_approval_deadline_includes_exactly_fourteen_days_in_expiry(self):
        young, due, delayed = [self.make_flagged()[0] for _ in range(3)]
        now = django_timezone.now()
        cutoff = now - timedelta(days=14)
        ScoreRun.objects.filter(pk=young.pk).update(decided_at=cutoff + timedelta(microseconds=1))
        ScoreRun.objects.filter(pk=due.pk).update(decided_at=cutoff)
        ScoreRun.objects.filter(pk=delayed.pk).update(decided_at=cutoff - timedelta(days=1))

        with patch("django.utils.timezone.now", return_value=now):
            reviewer = self.review_via_admin(young, "approve_flagged", due, delayed)
            self.assertEqual(ScoreAttempt.objects.public().get().run_id, young.pk)
            self.assertEqual(ScoreRun.objects.filter(status="flagged").count(), 2)
            call_command("expire_flagged_runs", stdout=StringIO())

        self.assertEqual(ScoreAttempt.objects.get().run_id, young.pk)
        for run in (due, delayed):
            run.refresh_from_db()
            self.assertEqual(run.status, "rejected")
            self.assertEqual(self.submit(run, score_submission(run.pk, 1000000)).json(), {
                **run.receipt_body, "run_status": "rejected",
            })
        entry = LogEntry.objects.get()
        self.assertEqual((entry.object_id, entry.user_id), (str(young.pk), reviewer.pk))
        self.assertEqual(entry.change_message, "Approved flagged run.")

    def test_delayed_review_cannot_change_best_before_expiry_job_runs(self):
        run, _ = self.make_flagged()
        ScoreRun.objects.update(decided_at=django_timezone.now() - timedelta(days=15))
        self.assertFalse(review_flagged_run(run.pk, approve=True))
        self.assertFalse(review_flagged_run(run.pk, approve=False))
        self.assertFalse(Score.objects.exists())
        self.assertFalse(ScoreAttempt.objects.public().exists())
        call_command("expire_flagged_runs", stdout=StringIO())
        run.refresh_from_db()
        self.assertEqual(run.status, "rejected")
        self.assertFalse(ScoreAttempt.objects.exists())
        self.assertFalse(LogEntry.objects.exists())

    def test_log_failure_rolls_back_the_review(self):
        run, _ = self.make_flagged()
        with patch("scores.admin.ScoreRunAdmin.log_change", side_effect=RuntimeError("log failed")):
            with self.assertRaisesMessage(RuntimeError, "log failed"):
                self.review_via_admin(run, "approve_flagged")
        self.assertEqual(ScoreRun.objects.get().status, "flagged")
        self.assertEqual(ScoreAttempt.objects.get().status, "flagged")
        self.assertFalse(Score.objects.exists())
        self.assertFalse(LogEntry.objects.exists())

    def test_approval_preserves_play_time_and_original_receipt(self):
        run, body = self.make_flagged()
        played_at = ScoreAttempt.objects.get().played_at
        self.assertEqual(self.client.get(SCORES_URL).json(), [])
        self.assertFalse(Score.objects.exists())
        self.review_via_admin(run, "approve_flagged")
        self.assertFalse(review_flagged_run(run.pk, approve=False))
        attempt = ScoreAttempt.objects.get()
        self.assertEqual((attempt.status, attempt.played_at), ("accepted", played_at))
        best = Score.objects.get()
        self.assertEqual((best.score, best.last_played_at), (body["score"], played_at))
        self.assertEqual(self.client.get(SCORES_URL).json()[0]["score"], body["score"])
        self.assertEqual(self.submit(run, body).json(), {**run.receipt_body, "run_status": "accepted"})
        self.assertEqual(ScoreRun.objects.get().receipt_body, run.receipt_body)

    def test_approval_does_not_lower_a_newer_best_or_move_activity_backwards(self):
        run, _ = self.make_flagged()
        best = Score.objects.create(player=self.player, nickname="Slime", score=1500000)
        self.assertTrue(review_flagged_run(run.pk, approve=True))
        current = Score.objects.get()
        self.assertEqual((current.score, current.last_played_at), (best.score, best.last_played_at))

    def test_admin_cannot_publish_flagged_attempt_by_direct_edit_or_bulk_delete(self):
        run, _ = self.make_flagged()
        attempt = ScoreAttempt.objects.get(run=run)
        self.client.force_login(get_user_model().objects.create_superuser(username="editor"))
        url = "/admin/scores/scoreattempt/"
        response = self.client.post(f"{url}{attempt.pk}/change/", {"status": "accepted"})
        self.assertEqual(response.status_code, 403)
        response = self.client.post(url, {
            "action": "delete_selected", "_selected_action": str(attempt.pk), "post": "yes"
        })
        self.assertEqual(response.status_code, 403)
        self.assertEqual(ScoreAttempt.objects.get().status, "flagged")

    def test_rejection_keeps_evidence_and_does_not_touch_leaderboard_or_best(self):
        self.submit(create_run(self.credential))
        best = Score.objects.values().get()
        leaderboard = self.client.get(SCORES_URL).json()
        run, body = self.make_flagged()
        self.assertTrue(PlayLog.objects.filter(score_run=run).exists())
        self.assertEqual(self.client.get(SCORES_URL).json(), leaderboard)
        before = django_timezone.now()
        reviewer = self.review_via_admin(run, "reject_flagged")
        entry = LogEntry.objects.get()
        self.assertEqual(entry.action_flag, CHANGE)
        self.assertEqual(entry.user_id, reviewer.pk)
        self.assertEqual(entry.content_type, ContentType.objects.get_for_model(ScoreRun))
        self.assertEqual(entry.object_id, str(run.pk))
        self.assertEqual(entry.change_message, "Rejected flagged run.")
        self.assertEqual(entry.object_repr, f"ScoreRun object ({run.pk})")
        self.assertGreaterEqual(entry.action_time, before)
        self.assertLessEqual(entry.action_time, django_timezone.now())
        self.assertFalse(review_flagged_run(run.pk, approve=True))
        self.assertEqual(PlayLog.objects.get().final_score, 120)
        self.assertFalse(ScoreAttempt.objects.filter(run=run).exists())
        self.assertEqual(Score.objects.values().get(), best)
        self.assertEqual(self.client.get(SCORES_URL).json(), leaderboard)
        self.assertEqual(self.submit(run, body).json(), {**run.receipt_body, "run_status": "rejected"})
        rejected = ScoreRun.objects.get(pk=run.pk)
        self.assertEqual((rejected.reason_code, rejected.evidence), (run.reason_code, run.evidence))

    def test_review_is_atomic_and_marks_legacy_player(self):
        run, _ = self.make_flagged()
        Player.objects.update(is_legacy=True)
        with patch("scores.services.update_player_best", side_effect=RuntimeError("failure")):
            with self.assertRaises(RuntimeError):
                review_flagged_run(run.pk, approve=True)
        self.assertEqual(ScoreRun.objects.get().status, "flagged")
        self.assertEqual(ScoreAttempt.objects.get().status, "flagged")
        self.assertTrue(review_flagged_run(run.pk, approve=True))
        self.assertTrue(Player.objects.get().legacy_modified)

    def test_expire_flagged_runs_and_evidence_retention_are_idempotent(self):
        now = django_timezone.now()
        young, due, old = [self.make_flagged()[0] for _ in range(3)]
        ScoreRun.objects.filter(pk=young.pk).update(decided_at=now - timedelta(days=14) + timedelta(seconds=1))
        ScoreRun.objects.filter(pk=due.pk).update(decided_at=now - timedelta(days=14))
        ScoreRun.objects.filter(pk=old.pk).update(decided_at=now - timedelta(days=180))
        self.assertEqual(PlayLog.objects.count(), 3)
        with patch("django.utils.timezone.now", return_value=now):
            for count in (2, 0):
                output = StringIO()
                call_command("expire_flagged_runs", stdout=output)
                self.assertIn(f"Rejected {count} flagged runs", output.getvalue())
        self.assertEqual(ScoreAttempt.objects.get().run_id, young.pk)
        self.assertEqual(PlayLog.objects.get().score_run_id, young.pk)
        self.assertEqual(ScoreRun.objects.get(pk=due.pk).evidence, due.evidence)
        old.refresh_from_db()
        self.assertEqual((old.status, old.reason_code, old.evidence), ("rejected", "score_above_cap", {}))
        self.assertTrue(old.receipt_body)

    def test_replay_after_a_day_does_not_refresh_but_fresh_submission_does(self):
        run = create_run(self.credential)
        first = self.submit(run)
        self.assertEqual(first.status_code, 201)
        before = PlayerCredential.objects.values().get()
        player_before = Player.objects.values().get()
        later = before["last_used_at"] + timedelta(days=1)
        with patch("django.utils.timezone.now", return_value=later):
            replay = self.submit(run)
            self.assertEqual((replay.status_code, replay.json()), (201, first.json()))
            self.assertNotIn(CREDENTIAL_COOKIE, replay.cookies)
            self.assertEqual(PlayerCredential.objects.values().get(), before)
            self.assertEqual(Player.objects.values().get(), player_before)
            fresh = self.submit(create_run(self.credential))
        self.assertEqual(fresh.status_code, 200)
        self.assertEqual(fresh.cookies[CREDENTIAL_COOKIE].value, self.cookie)
        self.assertEqual(Player.objects.get().last_seen_at, later)
        credential = PlayerCredential.objects.get()
        self.assertEqual(credential.last_used_at, later)
        self.assertEqual(credential.expires_at, later + timedelta(days=180))

    def test_claim_database_errors_propagate_without_a_receipt(self):
        run = create_run(self.credential)

        def fail_claim(execute, sql, params, many, context):
            if sql.startswith('UPDATE "scores_scorerun" SET "status"'):
                raise OperationalError("disk I/O error")
            return execute(sql, params, many, context)

        with connection.execute_wrapper(fail_claim):
            with self.assertRaisesMessage(OperationalError, "disk I/O error"):
                self.submit(run)
        run.refresh_from_db()
        self.assertEqual(run.status, ScoreRun.Status.ISSUED)
        self.assertIsNone(run.receipt_status)
        self.assertFalse(ScoreAttempt.objects.exists())
        self.assertFalse(Score.objects.exists())

    def test_write_exception_rolls_back_claim_attempt_and_best_and_allows_same_request_retry(self):
        run = create_run(self.credential)

        def fail_after_best_write(*args):
            update_player_best(*args)
            raise RuntimeError("storage failure")

        with patch("scores.services.update_player_best", side_effect=fail_after_best_write):
            with self.assertRaisesMessage(RuntimeError, "storage failure"):
                self.submit(run)
        run.refresh_from_db()
        self.assertEqual((run.status, run.request_digest), (ScoreRun.Status.ISSUED, ""))
        self.assertIsNone(run.receipt_body)
        self.assertFalse(PlayLog.objects.exists())
        self.assertFalse(ScoreAttempt.objects.exists())
        self.assertFalse(Score.objects.exists())
        retry = self.submit(run)
        self.assertEqual((retry.status_code, retry.json()["status"]), (201, "created"))

    @patch.object(ScoreRunIssueThrottle, "rate", "1/minute", create=True)
    @patch.object(ScoreRunSubmitThrottle, "rate", "1/minute", create=True)
    def test_issue_and_submit_throttle_by_player_in_separate_buckets(self):
        issued = self.post(RUNS_URL, {}, HTTP_X_CSRFTOKEN=self.csrf)
        self.assertEqual(issued.status_code, 201)
        _, another_cookie = create_device(self.player)
        self.browser.cookies[CREDENTIAL_COOKIE] = another_cookie
        throttled = self.post(
            RUNS_URL, {}, HTTP_X_CSRFTOKEN=self.csrf, HTTP_X_FORWARDED_FOR="192.0.2.1"
        )
        self.assertEqual((throttled.status_code, throttled.json()), (429, {"code": "throttled"}))
        self.assertGreater(int(throttled["Retry-After"]), 0)

        issued_run = ScoreRun.objects.get()
        self.assertEqual(self.submit(issued_run, score_submission(issued_run.pk, play_seconds=1)).status_code, 201)
        other_run = create_run(self.credential)
        throttled = self.submit(other_run)
        self.assertEqual((throttled.status_code, throttled.json()), (429, {"code": "throttled"}))
        self.assertGreater(int(throttled["Retry-After"]), 0)
        other_player = Player.objects.create(public_tag="SCORE2")
        _, other_cookie = create_device(other_player)
        self.browser.cookies[CREDENTIAL_COOKIE] = other_cookie
        self.assertEqual(self.post(RUNS_URL, {}, HTTP_X_CSRFTOKEN=self.csrf).status_code, 201)


class ScoreVisibilityAndPlayLogTests(TestCase):
    def test_leaderboard_filters_legacy_and_new_attempts_before_nickname_deduplication(self):
        legacy = Player.objects.create(public_tag="OLDONE", is_legacy=True)
        banned_legacy = Player.objects.create(public_tag="OLDTWO", is_legacy=True, is_banned=True)
        new = Player.objects.create(public_tag="NEWONE")
        banned = Player.objects.create(public_tag="NEWTWO", is_banned=True)
        credential, _ = create_device(new)
        banned_credential, _ = create_device(banned)
        with connection.cursor() as cursor:
            cursor.execute(
                "INSERT INTO scores_scoreattempt (nickname, score, played_at) VALUES (%s, %s, %s)",
                ["Old process", 10, django_timezone.now()],
            )
        ScoreAttempt.objects.create(nickname="Compat", score=20, status="accepted")
        ScoreAttempt.objects.create(player=legacy, nickname="Backfilled", score=30)
        ScoreAttempt.objects.create(player=banned_legacy, nickname="Banned old", score=1000)
        ScoreAttempt.objects.create(player=banned_legacy, nickname="Banned compat", score=999, status="accepted")
        ScoreAttempt.objects.create(player=new, run=create_run(credential), nickname="New", score=40, status="accepted")
        ScoreAttempt.objects.create(player=new, run=create_run(credential), nickname="New", score=998, status="flagged")
        ScoreAttempt.objects.create(player=new, run=create_run(credential), nickname="Pending", score=997)
        ScoreAttempt.objects.create(
            player=banned, run=create_run(banned_credential), nickname="Banned new", score=996, status="accepted"
        )

        response = self.client.get(SCORES_URL)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            [(row["nickname"], row["score"]) for row in response.json()],
            [("New", 40), ("Backfilled", 30), ("Compat", 20), ("Old process", 10)],
        )

    def test_legacy_log_rejects_reserved_keys_and_can_coexist_with_new_logs(self):
        player = Player.objects.create(public_tag="LOG001")
        credential, _ = create_device(player)
        run = create_run(credential)
        new_log = PlayLog.objects.create(
            player=player, score_run=run, anonymous_id=f"player:{player.pk}",
            run_id=f"srun:{run.pk}", final_score=100,
        )
        for anonymous_id, run_id in (
            (new_log.anonymous_id, new_log.run_id),
            (f" {new_log.anonymous_id} ", "legacy-run"),
            ("legacy-player", new_log.run_id),
        ):
            response = self.client.post(
                PLAYLOGS_URL, {"anonymous_id": anonymous_id, "run_id": run_id, "final_score": 0},
                content_type="application/json",
            )
            self.assertEqual((response.status_code, response.json()), (400, {"code": "reserved_playlog_id"}))

        legacy_payload = {"anonymous_id": "legacy-player", "run_id": "legacy-run", "final_score": 30}
        self.assertEqual(self.client.post(PLAYLOGS_URL, legacy_payload, content_type="application/json").status_code, 201)
        legacy_payload["final_score"] = 80
        self.assertEqual(self.client.post(PLAYLOGS_URL, legacy_payload, content_type="application/json").status_code, 200)
        self.assertEqual(PlayLog.objects.get(score_run__isnull=True).final_score, 80)
        new_log.refresh_from_db()
        self.assertEqual(new_log.final_score, 100)
        self.assertEqual(PlayLog.objects.count(), 2)

    def test_legacy_unreserved_keys_cannot_overwrite_a_run_linked_log(self):
        player = Player.objects.create(public_tag="LOG002")
        credential, _ = create_device(player)
        log = PlayLog.objects.create(
            player=player, score_run=create_run(credential),
            anonymous_id="nonreserved", run_id="nonreserved", final_score=150,
        )
        update = self.client.post(
            PLAYLOGS_URL, {"anonymous_id": log.anonymous_id, "run_id": log.run_id, "final_score": 5},
            content_type="application/json",
        )
        self.assertEqual((update.status_code, update.json()), (409, {"code": "playlog_conflict"}))
        log.refresh_from_db()
        self.assertEqual(log.final_score, 150)
        self.assertEqual(PlayLog.objects.count(), 1)


@override_settings(**RUN_API_SETTINGS)
class ConcurrentScoreRunTests(TransactionTestCase):
    def setUp(self):
        if connection.vendor == "sqlite" and connection.is_in_memory_db():
            self.skipTest("Set SQLITE_TEST_NAME to a temporary SQLite file to test writer contention.")
        caches["player_throttles"].clear()
        self.player = Player.objects.create(public_tag="RACE01")
        self.credential, self.cookie = create_device(self.player)

    def parallel_submit(self, requests, *, synchronize_at=None):
        # SQLite has one writer. Both requests must synchronize before either claims a run.
        if not synchronize_at or connection.vendor == "sqlite":
            synchronize_at = 'UPDATE "scores_scorerun" SET "status"'
        synchronized = Event()
        barrier = Barrier(2, action=synchronized.set, timeout=10)

        def synchronize(execute, sql, params, many, context):
            if sql.startswith(synchronize_at):
                barrier.wait()
            return execute(sql, params, many, context)

        def submit(request):
            run, score = request
            try:
                browser = Client(
                    enforce_csrf_checks=True, raise_request_exception=False, HTTP_ORIGIN=FRONTEND_ORIGIN
                )
                csrf = browser.get("/api/players/csrf/", secure=True).json()["csrf_token"]
                browser.cookies[CREDENTIAL_COOKIE] = self.cookie
                with connection.execute_wrapper(synchronize):
                    response = browser.post(
                        submission_url(run.pk), score_submission(run.pk, score),
                        content_type="application/json", secure=True, HTTP_X_CSRFTOKEN=csrf,
                    )
                return response
            finally:
                connection.close()

        with ThreadPoolExecutor(max_workers=2) as executor:
            result = list(executor.map(submit, requests, timeout=20))
        self.assertTrue(synchronized.is_set(), "Both transactions must reach the write barrier.")
        self.assertFalse(
            any(response.status_code >= 500 for response in result),
            [(r.status_code, r.exc_info and r.exc_info[1]) for r in result],
        )
        return [(response.status_code, response.json()) for response in result]

    def test_parallel_same_run_returns_same_committed_receipt(self):
        run = create_run(self.credential)
        first, second = self.parallel_submit([(run, 120), (run, 120)])
        self.assertEqual(first, second)
        self.assertEqual(first[0], 201)
        run.refresh_from_db()
        self.assertEqual(first, (run.receipt_status, run.receipt_body))
        self.assertEqual(ScoreAttempt.objects.count(), 1)
        self.assertEqual(PlayLog.objects.get().score_run_id, run.pk)
        self.assertEqual(Score.objects.count(), 1)

    def parallel_review(self, run, *, expire=False):
        # Both actions must select the pending record before either writes.
        barrier = Barrier(2, timeout=10)
        reviewers = {}
        actions = {}
        for name in ("approve_flagged", "reject_flagged"):
            reviewer = get_user_model().objects.create_superuser(username=name)
            reviewers[name] = reviewer.pk
            actions[name] = Client()
            actions[name].force_login(reviewer)

        def synchronize(execute, sql, params, many, context):
            if sql.startswith('UPDATE "scores_scorerun" SET "status"'):
                barrier.wait()
            return execute(sql, params, many, context)

        def review(name):
            try:
                with connection.execute_wrapper(synchronize):
                    if name == "expire":
                        call_command("expire_flagged_runs", stdout=StringIO())
                    else:
                        response = actions[name].post("/admin/scores/scorerun/", {
                            "action": name, "_selected_action": str(run.pk)
                        })
                        self.assertEqual(response.status_code, 302)
            finally:
                connection.close()

        with ThreadPoolExecutor(max_workers=2) as executor:
            names = ("approve_flagged", "expire" if expire else "reject_flagged")
            list(executor.map(review, names, timeout=20))
        return reviewers

    def test_two_reviewers_can_only_decide_a_flagged_run_once(self):
        run = create_run(self.credential)
        first, replay = self.parallel_submit([(run, 1000000), (run, 1000000)])
        self.assertEqual(first, replay)
        self.assertEqual(first[1]["run_status"], "flagged")
        reviewers = self.parallel_review(run)
        run.refresh_from_db()
        self.assertIn(run.status, ("accepted", "rejected"))
        approved = run.status == "accepted"
        winner = "approve_flagged" if approved else "reject_flagged"
        log = LogEntry.objects.get()
        self.assertEqual(log.user_id, reviewers[winner])
        self.assertEqual(log.change_message, "Approved flagged run." if approved else "Rejected flagged run.")
        self.assertEqual(run.receipt_body, first[1])
        self.assertEqual(ScoreAttempt.objects.public().count(), int(approved))
        self.assertEqual(Score.objects.count(), int(approved))

    def test_expiry_beats_concurrent_late_approval_without_admin_log(self):
        run = create_run(self.credential)
        first, _ = self.parallel_submit([(run, 1000000), (run, 1000000)])
        ScoreRun.objects.filter(pk=run.pk).update(decided_at=django_timezone.now() - timedelta(days=15))
        self.parallel_review(run, expire=True)
        run.refresh_from_db()
        self.assertEqual(run.status, "rejected")
        self.assertEqual((run.receipt_status, run.receipt_body), first)
        self.assertFalse(ScoreAttempt.objects.exists())
        self.assertFalse(Score.objects.exists())
        self.assertFalse(LogEntry.objects.exists())

    def test_parallel_expired_run_returns_same_committed_rejection(self):
        run = create_run(self.credential, expired=True)
        first, second = self.parallel_submit([(run, 120), (run, 120)])
        self.assertEqual(first, second)
        self.assertEqual((first[0], first[1]["code"]), (410, "run_expired"))
        run.refresh_from_db()
        self.assertEqual(first, (run.receipt_status, run.receipt_body))
        self.assertEqual(run.status, ScoreRun.Status.REJECTED)
        self.assertFalse(ScoreAttempt.objects.exists())
        self.assertFalse(Score.objects.exists())

    def assert_one_accepted_submission(self, expected_status):
        run = create_run(self.credential)
        results = self.parallel_submit([(run, 120), (run, 200)])
        self.assertCountEqual([code for code, _ in results], [expected_status, 409])
        self.assertIn((409, {"code": "run_already_submitted"}), results)
        accepted = next(body for code, body in results if code == expected_status)
        run.refresh_from_db()
        self.assertEqual((run.receipt_status, run.receipt_body), (expected_status, accepted))
        self.assertEqual(ScoreAttempt.objects.get().score, accepted["score"])
        self.assertEqual(PlayLog.objects.get().final_score, accepted["score"])
        self.assertEqual(Score.objects.get().score, accepted["score"])

    def test_parallel_same_run_with_different_payloads_accepts_only_one(self):
        self.assert_one_accepted_submission(201)

    def test_parallel_same_run_with_different_payloads_updates_existing_best_once(self):
        Score.objects.create(player=self.player, nickname=self.player.display_name, score=100)
        self.assert_one_accepted_submission(200)

    def test_parallel_runs_create_one_player_best_and_keep_the_higher_score(self):
        runs = [create_run(self.credential), create_run(self.credential)]
        results = self.parallel_submit(
            list(zip(runs, [120, 200])), synchronize_at='INSERT INTO "scores_score"'
        )
        self.assertCountEqual([code for code, _ in results], [200, 201])
        self.assertEqual(Score.objects.get().score, 200)
        self.assertCountEqual(ScoreAttempt.objects.values_list("score", flat=True), [120, 200])
        self.assertCountEqual(PlayLog.objects.values_list("final_score", flat=True), [120, 200])
        self.assertEqual(ScoreRun.objects.filter(status=ScoreRun.Status.ACCEPTED).count(), 2)

    def test_parallel_runs_cannot_lower_an_existing_best(self):
        Score.objects.create(player=self.player, nickname=self.player.display_name, score=100)
        runs = [create_run(self.credential), create_run(self.credential)]
        results = self.parallel_submit(
            list(zip(runs, [120, 200])), synchronize_at='UPDATE "scores_score" SET "score"'
        )
        self.assertEqual([code for code, _ in results], [200, 200])
        self.assertEqual(results[1][1]["status"], "updated")
        self.assertIn(results[0][1]["status"], {"updated", "kept"})
        self.assertEqual(Score.objects.get().score, 200)
        self.assertEqual(ScoreAttempt.objects.count(), 2)
