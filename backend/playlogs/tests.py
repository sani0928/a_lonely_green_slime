from hashlib import sha256
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.cache import caches
from django.test import TestCase, override_settings

from scores.models import Score, ScoreAttempt, ScoreRun
from scores.services import review_flagged_run
from scores.tests import (
    NOW, PLAYLOGS_URL, RUN_API_SETTINGS, ScoreRunApiMixin, create_run, score_submission,
)

from .models import PlayLog


@override_settings(**RUN_API_SETTINGS)
class JointSubmissionTests(ScoreRunApiMixin, TestCase):
    def test_consecutive_runs_have_separate_logs_and_keep_the_actual_final_score(self):
        first = create_run(self.credential, age=900)
        body = score_submission(first.pk, 1235, base_score=823, is_clear=True, play_seconds=900)
        body["playlog"]["started_at"] = "2026-01-31T12:00:00Z"
        body["playlog"]["snapshots"][0].update(
            minute=1, hp=4, max_hp=8, cells=5, attack=32, badges=["runner"],
        )
        self.assertEqual(self.submit(first, body).status_code, 201)
        first.refresh_from_db()
        log = PlayLog.objects.get(score_run=first)
        self.assertEqual(log.player_id, self.player.pk)
        self.assertEqual((log.anonymous_id, log.run_id), (f"player:{self.player.pk}", f"srun:{first.pk}"))
        self.assertEqual((log.started_at, log.ended_at), (NOW, first.decided_at))
        self.assertEqual((log.final_score, log.is_clear, log.play_seconds), (1235, True, 900))
        self.assertEqual(log.snapshots, body["playlog"]["snapshots"])
        self.assertEqual((log.contact_hits, log.projectile_hits, log.kills_total), (1, 2, 10))

        second = create_run(self.credential)
        response = self.submit(second)
        self.assertEqual((response.status_code, response.json()["status"]), (200, "kept"))
        self.assertEqual(PlayLog.objects.get(score_run=second).final_score, 120)
        self.assertEqual(PlayLog.objects.count(), 2)

    def test_retry_is_immutable_and_changes_to_log_alone_conflict(self):
        run = create_run(self.credential)
        body = score_submission(run.pk, play_seconds=60)
        first = self.submit(run, body)
        before = PlayLog.objects.values().get()
        body["playlog"]["started_at"] = "2026-01-31T21:00:00+09:00"
        retry = self.submit(run, body)
        self.assertEqual((retry.status_code, retry.json()), (201, first.json()))
        body["playlog"]["snapshots"][0]["kills"] += 1
        self.assertEqual(self.submit(run, body).status_code, 409)
        del body["playlog"]
        self.assertEqual(self.submit(run, body).status_code, 409)
        self.assertEqual(PlayLog.objects.values().get(), before)

    def test_score_only_receipt_still_ignores_playlog(self):
        run = create_run(self.credential)
        canonical = (
            '{"base_score":120,"client_version":"0.9.6","is_clear":false,'
            '"play_seconds":30.5,"run_id":"' + str(run.pk) + '","score":120}'
        )
        receipt = {"status": "created", "run_status": "accepted", "score": 120}
        ScoreRun.objects.update(
            status="accepted", request_digest=sha256(canonical.encode()).hexdigest(),
            receipt_status=201, receipt_body=receipt,
        )
        body = score_submission(run.pk)
        for payload in (body, {**body, "playlog": {"kills_total": 1}}):
            retry = self.submit(run, payload)
            self.assertEqual((retry.status_code, retry.json()), (201, receipt))
        del body["playlog"]
        self.assertEqual(self.submit(run, body).status_code, 201)
        self.assertEqual(self.submit(run, score_submission(run.pk, 121)).status_code, 409)
        self.assertFalse(PlayLog.objects.exists())

    def test_missing_log_is_flagged_and_cannot_be_added_on_retry(self):
        run = create_run(self.credential)
        body = score_submission(run.pk)
        del body["playlog"]
        first = self.submit(run, body)
        self.assertEqual((first.status_code, first.json()["code"]), (200, "playlog_missing"))
        self.assertEqual(ScoreAttempt.objects.get().status, "flagged")
        self.assertFalse(ScoreAttempt.objects.public().exists())
        self.assertFalse(Score.objects.exists())
        self.assertEqual(self.submit(run, body).json(), first.json())
        self.assertEqual(self.submit(run).status_code, 409)
        self.assertFalse(PlayLog.objects.exists())

    def test_snapshot_count_boundaries_and_truncation(self):
        for seconds, count, expected in (
            (59.999, 0, "accepted"), (59.999, 1, "flagged"),
            (60, 0, "accepted"), (60, 1, "accepted"), (60, 2, "accepted"),
            (180, 1, "flagged"), (180, 2, "accepted"), (180, 4, "accepted"),
            (180, 5, "flagged"), (9000, 120, "accepted"), (9000, 119, "accepted"),
            (9000, 118, "flagged"),
        ):
            with self.subTest(seconds=seconds, count=count):
                caches["player_throttles"].clear()
                run = create_run(self.credential, age=9000)
                body = score_submission(run.pk, play_seconds=seconds)
                body["playlog"]["snapshots"] = [{"t_sec": i + 1, "kills": 0} for i in range(count)]
                response = self.submit(run, body)
                self.assertEqual(response.json()["run_status"], expected)
                self.assertEqual(len(PlayLog.objects.get(score_run=run).snapshots), count)
                if expected == "flagged":
                    self.assertEqual(response.json()["code"], "playlog_mismatch")

    def test_log_reason_retains_score_cap_evidence(self):
        run = create_run(self.credential)
        body = score_submission(run.pk, 1_000_000)
        del body["playlog"]
        self.assertEqual(self.submit(run, body).json()["code"], "playlog_missing")
        run.refresh_from_db()
        self.assertEqual(run.evidence["score_cap"], 132000)
        self.assertFalse(PlayLog.objects.exists())

    def test_snapshot_order_time_and_kill_boundaries(self):
        for times, kills, expected in (
            ([60, 121], 10, "accepted"), ([60, 122], 10, "flagged"),
            ([60, 60], 10, "flagged"), ([61, 60], 10, "flagged"),
            ([60, 120], 11, "flagged"),
        ):
            with self.subTest(times=times, kills=kills):
                run = create_run(self.credential, age=120)
                body = score_submission(run.pk, play_seconds=120)
                body["playlog"]["snapshots"] = [{"t_sec": t, "kills": kills} for t in times]
                response = self.submit(run, body)
                self.assertEqual(response.json()["run_status"], expected)
                if expected == "flagged":
                    self.assertEqual(response.json()["code"], "playlog_mismatch")
                    run.refresh_from_db()
                    self.assertEqual(run.evidence["last_t_sec"], times[-1])
                    self.assertEqual(run.evidence["last_kills"], kills)

    def test_review_preserves_original_log_and_receipt(self):
        run = create_run(self.credential)
        body = score_submission(run.pk, play_seconds=60)
        body["playlog"]["kills_total"] = 0
        response = self.submit(run, body)
        self.assertEqual((response.status_code, response.json()["code"]), (200, "playlog_mismatch"))
        self.assertFalse(Score.objects.exists())
        self.assertFalse(ScoreAttempt.objects.public().exists())
        before = PlayLog.objects.values().get()
        self.assertTrue(review_flagged_run(run.pk, approve=True))
        self.assertEqual(self.submit(run, body).json(), {**response.json(), "run_status": "accepted"})
        self.assertEqual(PlayLog.objects.values().get(), before)
        self.assertEqual(ScoreRun.objects.get().receipt_body, response.json())
        self.assertEqual(Score.objects.get().score, 120)

    def test_bad_shape_limits_and_derived_fields_leave_run_issued(self):
        run = create_run(self.credential)
        body = score_submission(run.pk)
        valid = body["playlog"]
        for invalid in (
            None, [], {}, {**valid, "contact_hits": True}, {**valid, "kills_total": -1},
            {**valid, "projectile_hits": 1_000_001}, {**valid, "shooter_contact_hits": 1.0},
            {**valid, "shooter_projectile_hits": "1"}, {**valid, "started_at": "bad"},
            {**valid, "started_at": "0001-01-01T00:00:00+12:00"}, {**valid, "snapshots": {}},
            {**valid, "snapshots": [{"t_sec": 1, "kills": 1}] * 121},
            {**valid, "snapshots": [{"kills": 2}]},
            {**valid, "snapshots": [{"t_sec": 0, "kills": 1_000_001}]},
            {**valid, "snapshots": [{"t_sec": 0, "kills": 2, "badges": ["\x00"]}]},
            {**valid, "snapshots": [{"t_sec": 0, "kills": 2, "badges": ["a" * 65536]}]},
            *({**valid, key: 1} for key in ("final_score", "play_seconds", "ended_at", "is_clear", "player")),
        ):
            with self.subTest(invalid=str(invalid)[:200]):
                caches["player_throttles"].clear()
                response = self.submit(run, {**body, "playlog": invalid})
                self.assertEqual((response.status_code, response.json()), (400, {"code": "invalid_body"}))
        run.refresh_from_db()
        self.assertEqual((run.status, run.request_digest, run.receipt_body), ("issued", "", None))
        self.assertFalse(PlayLog.objects.exists())
        self.assertFalse(ScoreAttempt.objects.exists())
        self.assertFalse(Score.objects.exists())
        valid["kills_total"] = 1_000_000
        self.assertEqual(self.submit(run, body).status_code, 201)

    def test_log_write_failure_rolls_back_both_accepted_and_flagged_submissions(self):
        for score in (120, 1_000_000):
            run = create_run(self.credential)
            with patch.object(PlayLog.objects, "create", side_effect=RuntimeError("storage failure")):
                with self.assertRaisesMessage(RuntimeError, "storage failure"):
                    self.submit(run, score_submission(run.pk, score))
            run.refresh_from_db()
            self.assertEqual((run.status, run.request_digest, run.receipt_body), ("issued", "", None))
        self.assertFalse(Score.objects.exists())
        self.assertFalse(ScoreAttempt.objects.exists())
        self.assertFalse(PlayLog.objects.exists())
        self.assertEqual(self.submit(run, score_submission(run.pk, score)).json()["run_status"], "flagged")

    def test_rejection_precedes_log_verdict_and_writes_no_log(self):
        for run, code in ((create_run(self.credential), 422), (create_run(self.credential, expired=True), 410)):
            body = score_submission(run.pk, play_seconds=120)
            body["playlog"]["snapshots"] = []
            self.assertEqual(self.submit(run, body).status_code, code)
            self.assertEqual(self.submit(run, body).status_code, code)
        self.assertFalse(PlayLog.objects.exists())
        self.assertFalse(ScoreAttempt.objects.exists())

    def test_legacy_upsert_and_admin_cannot_modify_joint_log(self):
        self.assertEqual(self.submit(create_run(self.credential)).status_code, 201)
        joint = PlayLog.objects.get()
        reserved = {"anonymous_id": joint.anonymous_id, "run_id": joint.run_id, "final_score": 1}
        self.assertEqual(self.post(PLAYLOGS_URL, reserved).status_code, 400)
        legacy = {"anonymous_id": "anon_1", "run_id": "run_1", "final_score": 1}
        self.assertEqual(self.post(PLAYLOGS_URL, legacy).status_code, 201)
        self.assertEqual(self.post(PLAYLOGS_URL, {**legacy, "final_score": "2"}).status_code, 200)
        self.assertEqual(PlayLog.objects.get(score_run=None).final_score, 2)
        self.client.force_login(get_user_model().objects.create_superuser(username="reviewer"))
        url = "/admin/playlogs/playlog/"
        self.assertEqual(self.client.post(f"{url}{joint.pk}/change/", {"final_score": 1}).status_code, 403)
        self.assertEqual(self.client.post(url, {
            "action": "delete_selected", "_selected_action": str(joint.pk), "post": "yes",
        }).status_code, 403)
        joint.refresh_from_db()
        self.assertEqual(joint.final_score, 120)
