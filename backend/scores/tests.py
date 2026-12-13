from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from django.test import TestCase

from .models import Score, ScoreAttempt


SCORES_URL = "/api/scores/"
NOW = datetime(2026, 1, 31, 12, tzinfo=timezone.utc)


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
