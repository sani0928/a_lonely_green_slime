import base64
import hashlib
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from django.test import Client, TestCase, override_settings

from .models import GoogleAccount


HOST = "frontend-develop-9127566e.up.railway.app"
WEB = f"https://{HOST}"
LOGIN = "/auth/google/login/"
CALLBACK = "/auth/google/callback/"
ORIGINS = ("http://127.0.0.1:5173", "http://127.0.0.1:5174", "http://localhost:5173", "http://localhost:5174")
LOCAL = {"HTTP_X_SLIME_LOCAL_OAUTH": ORIGINS[0]}


@override_settings(
    ALLOWED_HOSTS=[HOST, "other.test"],
    RAILWAY_ENVIRONMENT_NAME="develop",
    GOOGLE_OAUTH_LOCAL_ENABLED=True,
    GOOGLE_OAUTH_CLIENT_ID="test-client",
    GOOGLE_OAUTH_REDIRECT_URI=WEB + CALLBACK,
    GAME_FRONTEND_URL=WEB,
    SESSION_COOKIE_SECURE=True,
    CSRF_COOKIE_SECURE=True,
)
class LocalOAuthTests(TestCase):
    def setUp(self):
        self.client = Client(enforce_csrf_checks=True, HTTP_HOST=HOST, HTTP_X_FORWARDED_PROTO="https")

    def start(self, path, origin=ORIGINS[0]):
        response = self.client.get(LOGIN, {"next": path}, HTTP_X_SLIME_LOCAL_OAUTH=origin)
        self.assertEqual(response.status_code, 302)
        self.assertTrue(response.cookies["sessionid"]["secure"])
        self.assertTrue(response.cookies["sessionid"]["httponly"])
        query = parse_qs(urlsplit(response.url).query)
        self.assertEqual(query["redirect_uri"], [origin + CALLBACK])
        return query

    def post(self, path, token):
        return self.client.post(
            path, {"nickname": "LocalPlayer"}, content_type="application/json",
            HTTP_ORIGIN=WEB, HTTP_X_CSRFTOKEN=token,
        )

    def csrf(self):
        return self.client.get("/api/players/csrf/").json()["csrf_token"]

    def test_local_requires_develop_opt_in_and_fixed_return(self):
        for flag in [{"RAILWAY_ENVIRONMENT_NAME": "production"}, {"GOOGLE_OAUTH_LOCAL_ENABLED": False}]:
            with self.settings(**flag):
                self.assertEqual(self.client.get(LOGIN, **LOCAL).status_code, 400)
        self.assertEqual(self.client.get(LOGIN, HTTP_HOST="other.test", **LOCAL).status_code, 400)
        self.assertEqual(self.client.get(LOGIN, HTTP_X_FORWARDED_PROTO="http", **LOCAL).status_code, 400)
        for path in ["//other.test", "/ko/?event_signup=1&next=evil", "http://127.0.0.1:5174/"]:
            self.assertEqual(self.client.get(LOGIN, {"next": path}, **LOCAL).status_code, 400)
        for origin in ["http://localhost:5175", "http://127.0.0.1:80", "http://localhost.evil.test:5173",
                       "https://localhost:5173", "//127.0.0.1:5174", "http://localhost:5173/", "1"]:
            self.assertEqual(self.client.get(LOGIN, HTTP_X_SLIME_LOCAL_OAUTH=origin).status_code, 400)
        web = self.client.get(LOGIN, {"next": ORIGINS[0] + CALLBACK})
        self.assertEqual(parse_qs(urlsplit(web.url).query)["redirect_uri"], [WEB + CALLBACK])
        self.assertEqual(self.client.session["google_oauth_next"], WEB + "/?event_signup=1")

    @patch("accounts.views.urlopen")
    def test_cross_flow_state_and_session_mismatches_never_exchange(self, exchange):
        query = self.start("/?event_signup=1")
        payload = {"state": query["state"][0], "code": "test"}
        self.assertEqual(self.client.get(CALLBACK, payload).status_code, 400)
        for other_origin in ORIGINS[1:]:
            self.assertEqual(self.client.get(CALLBACK, payload, HTTP_X_SLIME_LOCAL_OAUTH=other_origin).status_code, 400)
        self.assertEqual(self.client.get(CALLBACK, {**payload, "state": "wrong"}, **LOCAL).status_code, 400)
        other = Client(HTTP_HOST=HOST, HTTP_X_FORWARDED_PROTO="https")
        self.assertEqual(other.get(CALLBACK, payload, **LOCAL).status_code, 400)
        with self.settings(GOOGLE_OAUTH_LOCAL_ENABLED=False):
            self.assertEqual(self.client.get(CALLBACK, payload, **LOCAL).status_code, 400)
        exchange.assert_not_called()

    @patch("accounts.views.id_token.verify_oauth2_token")
    @patch("accounts.views.urlopen")
    def test_signup_then_existing_account_login_and_logout(self, exchange, verify):
        exchange.return_value.read.return_value = b'{"id_token":"test"}'
        for index, origin in enumerate(ORIGINS):
            path = "/ko/?event_signup=1" if index % 2 == 0 else "/?event_signup=1"
            query = self.start(path, origin)
            verify.return_value = {
                "sub": "synthetic", "email": "user@example.test",
                "email_verified": True, "nonce": query["nonce"][0],
            }
            payload = {"state": query["state"][0], "code": "test"}
            token = self.csrf()
            callback = self.client.get(CALLBACK, payload, HTTP_X_SLIME_LOCAL_OAUTH=origin)
            self.assertEqual(callback.url, path)
            body = parse_qs(exchange.call_args.args[0].data.decode())
            self.assertEqual(body["redirect_uri"], [origin + CALLBACK])
            digest = hashlib.sha256(body["code_verifier"][0].encode()).digest()
            self.assertEqual(base64.urlsafe_b64encode(digest).decode().rstrip("="), query["code_challenge"][0])
            self.assertEqual(self.client.get(CALLBACK, payload, HTTP_X_SLIME_LOCAL_OAUTH=origin).status_code, 400)
            if index == 0:
                self.assertTrue(self.client.get("/auth/me/").json()["signup_required"])
                self.assertEqual(self.post("/auth/signup/", token).status_code, 201)
            me = self.client.get("/auth/me/").json()
            self.assertTrue(me["authenticated"])
            self.assertGreater(me["session_remaining_ms"], 0)
            self.assertEqual(self.post("/auth/logout/", token).status_code, 403)
            self.assertEqual(self.post("/auth/logout/", self.csrf()).status_code, 200)
            self.assertFalse(self.client.get("/auth/me/").json()["authenticated"])
        self.assertEqual(GoogleAccount.objects.count(), 1)
