import hashlib
import hmac
import json
from datetime import datetime, timedelta, timezone as datetime_timezone
from unittest.mock import patch

from django.contrib.auth.models import User
from django.test import TestCase, override_settings
from django.utils import timezone
from redis.exceptions import ConnectionError

from accounts.models import EventConsent, GoogleAccount
from .models import Event, EventPrize, EventRun
from .services import CONSENT_VERSION, event_status, make_ticket, ranking_rows, refresh_prizes, state_hash


class EventRankingTests(TestCase):
    def setUp(self):
        now = timezone.now()
        self.event = Event.objects.create(starts_at=now, ends_at=now + timedelta(days=6))
        self.first = self.make_user("first", "first@example.com")
        self.second = self.make_user("second", "second@example.com")

    def make_user(self, nickname, email):
        user = User.objects.create_user(username=nickname)
        GoogleAccount.objects.create(user=user, google_sub=f"sub-{nickname}", event_nickname=nickname, email=email, email_verified=True)
        return user

    def finish(self, user, score, seconds=1):
        started = timezone.now()
        return EventRun.objects.create(
            event=self.event, user=user, status=EventRun.Status.FINISHED,
            started_at=started, finished_at=started + timedelta(seconds=seconds), score=score, play_seconds=seconds, seed="seed",
        )

    def test_high_score_and_aggregate_rankings_are_account_based(self):
        self.finish(self.first, 100, 1)
        self.finish(self.first, 70, 2)
        self.finish(self.second, 120, 3)
        high = ranking_rows(self.event, "high_score")
        aggregate = ranking_rows(self.event, "aggregate")
        self.assertEqual(high[0]["user"], self.second)
        self.assertEqual(high[0]["score"], 120)
        self.assertEqual(aggregate[0]["user"], self.first)
        self.assertEqual(aggregate[0]["score"], 170)

    def test_prizes_use_distinct_winners_with_high_score_priority(self):
        self.finish(self.first, 200, 1)
        self.finish(self.first, 150, 2)
        self.finish(self.second, 180, 3)
        refresh_prizes(self.event)
        high = EventPrize.objects.get(event=self.event, category=EventPrize.Category.HIGH_SCORE)
        aggregate = EventPrize.objects.get(event=self.event, category=EventPrize.Category.AGGREGATE)
        self.assertEqual(high.user, self.first)
        self.assertEqual(aggregate.user, self.second)


@override_settings(EVENT_AUTHORITATIVE_CORE_READY=True, EVENT_GAME_WS_URL="ws://event.test", EVENT_INTERNAL_SECRET="test-key")
class EventRunApiTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(username="player")
        GoogleAccount.objects.create(user=self.user, google_sub="sub-player", event_nickname="Player")
        EventConsent.objects.create(user=self.user, version=CONSENT_VERSION)
        self.client.force_login(self.user)
        # Saturday at 22:50 and 23:05 KST.
        self.started = datetime(2026, 12, 12, 13, 50, tzinfo=datetime_timezone.utc)
        self.after_cutoff = self.started + timedelta(minutes=15)
        self.event = event_status(self.started)["event"]
        self.run = EventRun.objects.create(event=self.event, user=self.user, started_at=self.started, seed="seed")

    def resume(self, run_id=None):
        return self.client.post("/api/events/resume/", {"run_id": str(run_id or self.run.id)}, content_type="application/json")

    def finalize(self, **fields):
        payload = {"run_id": str(self.run.id), "score": 120, "play_seconds": 2.5, "state": {"kills": 2}, **fields}
        body = json.dumps(payload).encode()
        signature = hmac.new(b"test-key", body, hashlib.sha256).hexdigest()
        return self.client.post("/api/events/internal/finalize/", body, content_type="application/json", HTTP_X_EVENT_SIGNATURE=signature)

    @patch("events.views.make_ticket", return_value="ticket")
    def test_cutoff_blocks_entry_and_allows_existing_run_resume(self, make_ticket):
        with patch("django.utils.timezone.now", return_value=self.after_cutoff):
            self.assertEqual(self.client.post("/api/events/entry/").status_code, 409)
            status = self.client.get("/api/events/current/").json()
            self.assertEqual(status["active_run_id"], str(self.run.id))
            response = self.resume()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["run_id"], str(self.run.id))
        self.assertEqual(response.json()["ticket"], "ticket")
        make_ticket.assert_called_once_with(self.run, resume=True)
        self.assertEqual(EventRun.objects.count(), 1)

    @patch("events.views.make_ticket")
    def test_resume_is_restricted_to_the_run_owner(self, make_ticket):
        other_user = User.objects.create_user(username="other")
        GoogleAccount.objects.create(user=other_user, google_sub="sub-other", event_nickname="Other")
        self.client.force_login(other_user)
        self.assertEqual(self.resume().status_code, 404)
        self.assertIsNone(self.client.get("/api/events/current/").json()["active_run_id"])
        make_ticket.assert_not_called()

    @patch("events.views.make_ticket", side_effect=ConnectionError("connection lost"))
    def test_resume_reports_ticket_outage_as_retryable(self, _):
        self.assertEqual(self.resume().status_code, 503)

    @patch("events.views.make_ticket", side_effect=ConnectionError("connection lost"))
    def test_failed_initial_ticket_does_not_leave_an_unresumable_run(self, _):
        self.run.delete()
        with patch("django.utils.timezone.now", return_value=self.started):
            self.assertEqual(self.client.post("/api/events/entry/").status_code, 503)
        self.assertFalse(EventRun.objects.exists())

    @patch("events.services.redis_client")
    def test_entry_reserves_state_with_nx_and_resume_only_mints_a_ticket(self, redis_client):
        pipe = redis_client.return_value.pipeline.return_value.__enter__.return_value
        ticket = make_ticket(self.run, resume=False)
        reservation, entry = pipe.set.call_args_list
        self.assertEqual(reservation.args[0], f"event:run:{self.run.id}")
        self.assertTrue(reservation.kwargs["nx"])
        self.assertEqual(json.loads(reservation.args[1])["startedAt"], int(self.started.timestamp() * 1000))
        self.assertEqual(entry.args[0], f"event:ticket:{ticket}")
        self.assertFalse(json.loads(entry.args[1])["resume"])
        pipe.execute.assert_called_once()

        pipe.reset_mock()
        ticket = make_ticket(self.run, resume=True)
        pipe.set.assert_called_once()
        self.assertEqual(pipe.set.call_args.args[0], f"event:ticket:{ticket}")
        self.assertTrue(json.loads(pipe.set.call_args.args[1])["resume"])

    def test_duplicate_finalize_keeps_the_original_result_and_prizes(self):
        self.assertEqual(self.finalize().status_code, 200)
        self.run.refresh_from_db()
        finished_at = self.run.finished_at
        winner = EventPrize.objects.get(event=self.event, category=EventPrize.Category.HIGH_SCORE)

        with patch.object(EventRun.objects, "select_for_update", wraps=EventRun.objects.select_for_update) as lock:
            repeated = self.finalize(score=999, play_seconds=3600, state={"kills": 99})
        lock.assert_called_once()
        self.assertEqual(repeated.status_code, 200)
        self.assertTrue(repeated.json()["idempotent"])
        self.assertEqual(repeated.json()["score"], 120)
        self.run.refresh_from_db()
        winner.refresh_from_db()
        self.assertEqual(self.run.score, 120)
        self.assertEqual(self.run.play_seconds, 2.5)
        self.assertEqual(self.run.finished_at, finished_at)
        self.assertEqual(self.run.final_state_hash, state_hash({"kills": 2}))
        self.assertEqual(winner.score, 120)
        self.assertEqual(self.resume().json(), {"run_id": str(self.run.id), "result": {"score": 120}})

    def test_excluded_runs_never_acknowledge_a_verified_score(self):
        for status in [EventRun.Status.HELD, EventRun.Status.INVALID]:
            with self.subTest(status=status):
                self.run.status = status
                self.run.save(update_fields=["status"])
                response = self.finalize()
                self.assertEqual(response.json(), {"ok": True, "status": status, "idempotent": True})
                self.assertEqual(self.resume().status_code, 409)

    def test_finalize_can_retry_after_prize_update_fails(self):
        with patch("events.views.refresh_prizes", side_effect=RuntimeError("prize update failed")):
            with self.assertRaises(RuntimeError):
                self.finalize()
        self.run.refresh_from_db()
        self.assertEqual(self.run.status, EventRun.Status.ACTIVE)
        self.assertEqual(self.finalize().status_code, 200)
        self.assertTrue(EventPrize.objects.filter(event=self.event, score=120).exists())
