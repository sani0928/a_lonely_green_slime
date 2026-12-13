from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from django.test import Client, RequestFactory, SimpleTestCase, TestCase, override_settings

from .views import _frontend_url


@override_settings(GAME_FRONTEND_URL="http://localhost:5173")
class FrontendRedirectTests(SimpleTestCase):
    def test_uses_configured_frontend_for_missing_next_url(self):
        request = RequestFactory().get("/auth/google/login/")
        self.assertEqual(_frontend_url(request), "http://localhost:5173/?event_signup=1")

    def test_rejects_untrusted_next_url(self):
        request = RequestFactory().get("/auth/google/login/?next=https://example.invalid")
        self.assertEqual(_frontend_url(request), "http://localhost:5173/?event_signup=1")

    def test_allows_configured_frontend_next_url(self):
        request = RequestFactory().get("/auth/google/login/?next=http://localhost:5173/?event_signup=1")
        self.assertEqual(_frontend_url(request), "http://localhost:5173/?event_signup=1")


@override_settings(
    ALLOWED_HOSTS=["game.test"],
    GAME_FRONTEND_URL="https://game.test",
    GOOGLE_OAUTH_CLIENT_ID="test-client",
    GOOGLE_OAUTH_REDIRECT_URI="https://game.test/auth/google/callback/",
    SESSION_COOKIE_SECURE=True,
    CSRF_COOKIE_SECURE=True,
)
class ProxiedSignupTests(TestCase):
    @patch("accounts.views.id_token.verify_oauth2_token")
    @patch("accounts.views.urlopen")
    def test_callback_signup_and_csrf_rotation(self, exchange, verify):
        client = Client(enforce_csrf_checks=True, HTTP_HOST="game.test", HTTP_X_FORWARDED_PROTO="https")
        login = client.get("/auth/google/login/")
        query = parse_qs(urlsplit(login.url).query)
        self.assertEqual(query["redirect_uri"], ["https://game.test/auth/google/callback/"])
        self.assertTrue(login.cookies["sessionid"]["secure"])
        self.assertFalse(login.cookies["sessionid"]["domain"])
        exchange.return_value.read.return_value = b'{"id_token":"test"}'
        verify.return_value = {
            "sub": "test", "email": "user@example.test", "email_verified": True, "nonce": query["nonce"][0],
        }
        callback = client.get("/auth/google/callback/", {"state": query["state"][0], "code": "test"})
        self.assertEqual(callback.url, "https://game.test/?event_signup=1")

        def post(path, token):
            return client.post(
                path, {"nickname": "TestUser"}, content_type="application/json",
                HTTP_ORIGIN="https://game.test", HTTP_X_CSRFTOKEN=token,
            )

        token = client.get("/api/players/csrf/").json()["csrf_token"]
        self.assertEqual(post("/auth/signup/", token).status_code, 201)
        self.assertEqual(post("/api/events/consent/", token).status_code, 403)
        fresh = client.get("/api/players/csrf/").json()["csrf_token"]
        self.assertEqual(post("/api/events/consent/", fresh).status_code, 200)
