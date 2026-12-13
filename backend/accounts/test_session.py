from datetime import timedelta

from django.contrib.auth.models import User
from django.contrib.sessions.models import Session
from django.test import TestCase
from django.utils import timezone

from .models import GoogleAccount


class GoogleSessionTests(TestCase):
    endpoints = ("/auth/me/", "/api/events/current/")

    def test_remaining_lifetime_follows_stored_expiry_and_logout(self):
        user = User.objects.create_user(username="test-user")
        self.client.force_login(user)
        for path in self.endpoints:
            self.assertFalse(self.client.get(path).json()["authenticated"])

        GoogleAccount.objects.create(user=user, google_sub="test", event_nickname="W" * 32)
        Session.objects.filter(pk=self.client.session.session_key).update(
            expire_date=timezone.now() + timedelta(minutes=2)
        )
        for path in self.endpoints:
            status = self.client.get(path).json()
            self.assertTrue(status["authenticated"])
            self.assertTrue(0 < status["session_remaining_ms"] <= 120_000)
            self.assertNotIn("email", status)

        self.client.post("/auth/logout/")
        for path in self.endpoints:
            status = self.client.get(path).json()
            self.assertFalse(status["authenticated"])
            self.assertNotIn("session_remaining_ms", status)
