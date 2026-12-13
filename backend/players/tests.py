from datetime import datetime, timedelta, timezone
from hashlib import sha256
from io import StringIO
from secrets import token_urlsafe
from unittest.mock import patch
from uuid import uuid4

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.cache import caches
from django.core.checks import run_checks
from django.core.management import call_command
from django.test import Client, TestCase, override_settings

from accounts.models import GoogleAccount
from scores.models import ScoreAttempt, ScoreRun

from .authentication import CREDENTIAL_COOKIE
from .models import Player, PlayerCredential, PlayerNameChange
from .throttles import PlayerCreateThrottle


CREATE_URL = "/api/players/"
CSRF_URL = "/api/players/csrf/"
ME_URL = "/api/players/me/"
REVOKE_URL = "/api/players/me/credential"
FRONTEND_ORIGIN = "https://front.ranking.test"
API_HOST = "api.ranking.test"
NOW = datetime(2026, 7, 1, 12, tzinfo=timezone.utc)


@override_settings(
    ALLOWED_HOSTS=[API_HOST, "testserver"],
    CORS_ALLOWED_ORIGINS=[FRONTEND_ORIGIN],
    CORS_ALLOW_CREDENTIALS=True,
    CSRF_TRUSTED_ORIGINS=[FRONTEND_ORIGIN],
    CSRF_COOKIE_SECURE=True,
    SCORES_NEW_PATH_ENABLED=True,
    CACHES={
        "default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"},
        "player_throttles": {
            "BACKEND": "django.core.cache.backends.locmem.LocMemCache",
            "LOCATION": "players-api-tests",
        },
    },
)
class PlayerApiTests(TestCase):
    def setUp(self):
        caches["player_throttles"].clear()
        self.browser = Client(enforce_csrf_checks=True, HTTP_HOST=API_HOST, HTTP_ORIGIN=FRONTEND_ORIGIN)
        self.csrf_response = self.browser.get(CSRF_URL, secure=True)
        self.csrf_token = self.csrf_response.json()["csrf_token"]

    def unsafe(self, method, path, data=None, *, token=True, **extra):
        if token is True:
            token = self.csrf_token
        if token is not None:
            extra["HTTP_X_CSRFTOKEN"] = token
        return method(path, data, content_type="application/json", secure=True, **extra)

    def create(self, **data):
        return self.unsafe(self.browser.post, CREATE_URL, data)

    def get_me(self):
        return self.browser.get(ME_URL, secure=True)

    def assert_auth_error(self, response, code):
        self.assertEqual(response.status_code, 401)
        self.assertEqual(response.json(), {"code": code})
        self.assertEqual(response["WWW-Authenticate"], "Player")
        self.assertIn("no-store", response["Cache-Control"])

    def assert_csrf_failed(self, response):
        self.assertEqual(response.status_code, 403)
        self.assertEqual(response.json(), {"code": "csrf_failed"})
        self.assertIn("no-store", response["Cache-Control"])

    def test_csrf_bootstrap_sets_host_only_cookie_and_returns_masked_token(self):
        response = self.csrf_response
        self.assertEqual(response.status_code, 200)
        self.assertIn("no-store", response["Cache-Control"])
        self.assertEqual(response["Access-Control-Allow-Origin"], FRONTEND_ORIGIN)
        self.assertEqual(response["Access-Control-Allow-Credentials"], "true")
        cookie = response.cookies[settings.CSRF_COOKIE_NAME]
        self.assertEqual(cookie["domain"], "")
        self.assertTrue(cookie["secure"])
        self.assertNotEqual(self.csrf_token, cookie.value)
        self.assertIs(response.json()["scores_new_path_enabled"], True)
        with self.settings(SCORES_NEW_PATH_ENABLED=False):
            self.assertIs(self.browser.get(CSRF_URL, secure=True).json()["scores_new_path_enabled"], False)

    @override_settings(SCORES_NEW_PATH_ENABLED=False)
    def test_issuance_is_404_when_disabled_even_without_csrf_token(self):
        for token in (None, self.csrf_token):
            with self.subTest(has_token=token is not None):
                response = self.unsafe(self.browser.post, CREATE_URL, {}, token=token)
                self.assertEqual(response.status_code, 404)
                self.assertNotIn(CREDENTIAL_COOKIE, response.cookies)

        self.assertFalse(Player.objects.exists())
        self.assertFalse(PlayerCredential.objects.exists())

    def test_create_sets_secure_cookie_and_only_stores_a_hash(self):
        response = self.create(display_name="　")
        self.assertEqual(response.status_code, 201)
        self.assertIn("no-store", response["Cache-Control"])
        player = Player.objects.get()
        self.assertEqual(
            response.json(),
            {"player_id": str(player.pk), "public_tag": player.public_tag, "display_name": "Player"},
        )
        self.assertRegex(player.public_tag, r"^[0-9A-HJKMNP-TV-Z]{6}$")
        self.assertEqual(player.display_name_norm, "player")
        cookie = response.cookies[CREDENTIAL_COOKIE]
        self.assertTrue(cookie["secure"])
        self.assertTrue(cookie["httponly"])
        self.assertEqual(cookie["samesite"], "Lax")
        self.assertEqual(cookie["path"], "/")
        self.assertEqual(cookie["domain"], "")
        self.assertEqual(cookie["max-age"], 15552000)
        credential_id, secret = cookie.value.split(".", 1)
        self.assertEqual(len(secret), 43)
        credential = PlayerCredential.objects.get(player=player)
        self.assertEqual(credential_id, str(credential.pk))
        self.assertEqual(credential.secret_hash, sha256(secret.encode()).hexdigest())
        self.assertEqual(credential.expires_at, credential.last_used_at + timedelta(days=180))
        self.assertNotIn(secret.encode(), response.content)
        me = self.get_me()
        self.assertEqual(me.status_code, 200)
        self.assertEqual(me.json(), response.json())
        self.assertIn("no-store", me["Cache-Control"])

    def test_credential_errors_are_401_with_player_challenge(self):
        self.assert_auth_error(self.get_me(), "credential_missing")
        issued = self.create()
        value = issued.cookies[CREDENTIAL_COOKIE].value
        credential_id, secret = value.split(".", 1)
        replacement = "A" if secret[0] != "A" else "B"
        invalid_values = (
            "",
            "invalid",
            f"{uuid4()}.{secret}",
            f"{credential_id}.{replacement}{secret[1:]}",
        )
        for index, invalid_value in enumerate(invalid_values):
            with self.subTest(index=index):
                self.browser.cookies[CREDENTIAL_COOKIE] = invalid_value
                self.assert_auth_error(self.get_me(), "credential_invalid")

        self.browser.cookies[CREDENTIAL_COOKIE] = value
        PlayerCredential.objects.update(expires_at=NOW)
        with patch("django.utils.timezone.now", return_value=NOW):
            self.assert_auth_error(self.get_me(), "credential_expired")
        PlayerCredential.objects.update(revoked_at=NOW, expires_at=NOW + timedelta(days=1))
        with patch("django.utils.timezone.now", return_value=NOW):
            self.assert_auth_error(self.get_me(), "credential_invalid")

    def test_ban_denies_actions_without_changing_state(self):
        self.create()
        Player.objects.update(is_banned=True)
        for response in (
            self.get_me(),
            self.unsafe(self.browser.patch, ME_URL, {"display_name": "New name"}),
            self.unsafe(self.browser.delete, REVOKE_URL),
        ):
            self.assertEqual(response.status_code, 403)
            self.assertEqual(response.json(), {"code": "player_banned"})
            self.assertNotIn(CREDENTIAL_COOKIE, response.cookies)
        self.assertFalse(PlayerNameChange.objects.exists())
        self.assertIsNone(PlayerCredential.objects.get().revoked_at)

    def test_admin_ban_takes_precedence_over_revocation_only_after_verifying_secret(self):
        self.create()
        player = Player.objects.get()
        legacy = Player.objects.create(public_tag="OLD123", is_legacy=True)
        PlayerCredential.objects.update(revoked_at=NOW)
        self.assert_auth_error(self.get_me(), "credential_invalid")
        self.client.force_login(get_user_model().objects.create_superuser(username="moderator"))
        response = self.client.post("/admin/players/player/", {
            "action": "ban_selected", "_selected_action": [str(player.pk), str(legacy.pk)],
        })
        self.assertEqual(response.status_code, 302)
        self.assertEqual(Player.objects.filter(is_banned=True).count(), 2)
        self.assertEqual(Player.objects.get(legacy_modified=True).pk, legacy.pk)
        banned = self.get_me()
        self.assertEqual((banned.status_code, banned.json()), (403, {"code": "player_banned"}))
        self.browser.cookies[CREDENTIAL_COOKIE] = f"{PlayerCredential.objects.get().pk}.{'!' * 43}"
        self.assert_auth_error(self.get_me(), "credential_invalid")

    def test_revoke_deletes_cookie_and_revokes_only_the_current_device(self):
        issued = self.create()
        cookie_value = issued.cookies[CREDENTIAL_COOKIE].value
        credential = PlayerCredential.objects.get()
        secret = token_urlsafe(32)
        other = PlayerCredential.objects.create(
            player=credential.player,
            secret_hash=sha256(secret.encode()).hexdigest(),
            expires_at=credential.expires_at,
        )

        response = self.unsafe(self.browser.delete, REVOKE_URL)

        self.assertEqual(response.status_code, 204)
        self.assertEqual(response.cookies[CREDENTIAL_COOKIE]["max-age"], 0)
        self.assertEqual(response.cookies[CREDENTIAL_COOKIE].value, "")
        credential.refresh_from_db()
        self.assertIsNotNone(credential.revoked_at)
        self.assertEqual(credential.revoke_reason, "device_revoked")
        other.refresh_from_db()
        self.assertIsNone(other.revoked_at)
        self.browser.cookies[CREDENTIAL_COOKIE] = cookie_value
        self.assert_auth_error(self.get_me(), "credential_invalid")
        self.browser.cookies[CREDENTIAL_COOKIE] = f"{other.pk}.{secret}"
        self.assertEqual(self.get_me().json(), issued.json())

    def test_revoke_at_renewal_boundary_keeps_cookie_deleted(self):
        with patch("django.utils.timezone.now", return_value=NOW):
            self.create()
        original_expiry = PlayerCredential.objects.get().expires_at

        with patch("django.utils.timezone.now", return_value=NOW + timedelta(days=1)):
            response = self.unsafe(self.browser.delete, REVOKE_URL)

        self.assertEqual(response.status_code, 204)
        self.assertEqual(response.cookies[CREDENTIAL_COOKIE]["max-age"], 0)
        self.assertEqual(response.cookies[CREDENTIAL_COOKIE].value, "")
        self.assertEqual(PlayerCredential.objects.get().expires_at, original_expiry)

    @override_settings(STATICFILES_STORAGE="django.contrib.staticfiles.storage.StaticFilesStorage")
    def test_admin_can_force_revoke_without_access_to_the_secret_hash(self):
        self.create()
        Player.objects.update(is_legacy=True)
        credential = PlayerCredential.objects.get()
        admin = get_user_model().objects.create_superuser(username="player-admin", password="test")
        self.client.force_login(admin)
        admin_url = "/admin/players/playercredential/"
        detail = self.client.get(f"{admin_url}{credential.pk}/change/")
        self.assertEqual(detail.status_code, 200)
        self.assertNotContains(detail, credential.secret_hash)

        response = self.client.post(
            admin_url, {"action": "revoke_selected", "_selected_action": str(credential.pk)}
        )

        self.assertEqual(response.status_code, 302)
        credential.refresh_from_db()
        self.assertIsNotNone(credential.revoked_at)
        self.assertEqual(credential.revoke_reason, "admin_revoked")
        self.assertTrue(Player.objects.get().legacy_modified)
        self.assert_auth_error(self.get_me(), "credential_invalid")

    def test_unsafe_methods_reject_missing_and_incorrect_csrf(self):
        for token in (None, "A" * 64):
            with self.subTest(method="POST", token=bool(token)):
                self.assert_csrf_failed(self.unsafe(self.browser.post, CREATE_URL, {}, token=token))
        self.assertFalse(Player.objects.exists())
        self.create()

        for method, path, payload in (
            (self.browser.patch, ME_URL, {"display_name": "New name"}),
            (self.browser.delete, REVOKE_URL, None),
        ):
            for token in (None, "A" * 64):
                with self.subTest(path=path, token=bool(token)):
                    self.assert_csrf_failed(self.unsafe(method, path, payload, token=token))
        self.assertFalse(PlayerNameChange.objects.exists())
        self.assertIsNone(PlayerCredential.objects.get().revoked_at)

    def test_untrusted_origin_with_valid_token_cannot_issue_player(self):
        response = self.unsafe(
            self.browser.post, CREATE_URL, {}, HTTP_ORIGIN="https://outside.ranking.test"
        )
        self.assert_csrf_failed(response)
        self.assertNotIn("Access-Control-Allow-Origin", response.headers)
        self.assertFalse(Player.objects.exists())

    def test_renewal_extends_database_and_cookie_only_after_one_day(self):
        with patch("django.utils.timezone.now", return_value=NOW):
            issued = self.create()
        cookie_value = issued.cookies[CREDENTIAL_COOKIE].value
        credential = PlayerCredential.objects.get()
        first_expiry = credential.expires_at

        with patch("django.utils.timezone.now", return_value=NOW + timedelta(hours=23)):
            early = self.get_me()
        self.assertEqual(early.status_code, 200)
        self.assertNotIn(CREDENTIAL_COOKIE, early.cookies)
        credential.refresh_from_db()
        self.assertEqual(credential.expires_at, first_expiry)

        renewal = NOW + timedelta(days=1)
        with patch("django.utils.timezone.now", return_value=renewal):
            response = self.get_me()
            again = self.get_me()
        self.assertEqual(response.status_code, 200)
        renewed_cookie = response.cookies[CREDENTIAL_COOKIE]
        self.assertEqual(renewed_cookie.value, cookie_value)
        self.assertEqual(renewed_cookie["max-age"], 15552000)
        self.assertNotIn(CREDENTIAL_COOKIE, again.cookies)
        credential.refresh_from_db()
        self.assertEqual(credential.last_used_at, renewal)
        self.assertEqual(credential.expires_at, renewal + timedelta(days=180))
        self.assertEqual(Player.objects.get().last_seen_at, renewal)

    def test_normalizes_display_name_and_keeps_public_tags_distinct(self):
        first = self.create(display_name="　Ｍi\u200fn\x00t  　슬라임　")
        second_browser = Client(
            enforce_csrf_checks=True, HTTP_HOST=API_HOST, HTTP_ORIGIN=FRONTEND_ORIGIN
        )
        token = second_browser.get(CSRF_URL, secure=True).json()["csrf_token"]
        second = self.unsafe(
            second_browser.post, CREATE_URL, {"display_name": "Mint 슬라임"}, token=token
        )

        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 201)
        self.assertEqual(first.json()["display_name"], "Mint 슬라임")
        self.assertEqual(second.json()["display_name"], "Mint 슬라임")
        self.assertNotEqual(first.json()["public_tag"], second.json()["public_tag"])
        self.assertEqual(Player.objects.filter(display_name_norm="mint 슬라임").count(), 2)

    def test_name_length_is_checked_after_normalization(self):
        for value in ("ﬃ" * 11, "ᄀ" * 21, "한" + "Ａ" * 20, "a\u202e", 42):
            with self.subTest(name=value):
                response = self.create(display_name=value)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json(), {"code": "invalid_display_name"})
        self.assertFalse(Player.objects.exists())
        for value in ("한" + "Ａ" * 19, "Ａ" * 32):
            with self.subTest(name=value):
                self.assertEqual(self.create(display_name=value).status_code, 201)

    def test_name_needs_two_visible_characters_after_removing_fillers(self):
        for invisible in "\u115f\u1160\u3164\uffa0\u2800":
            for value in (invisible * 2, f"A{invisible}"):
                with self.subTest(name=value):
                    self.assertEqual(self.create(display_name=value).status_code, 400)
        for value in ("a \u0301", "\u034f\ufe0f", "\u200b\u200b", "AB\ud800"):
            self.assertEqual(self.create(display_name=value).status_code, 400)
        self.assertFalse(Player.objects.exists())

        created = self.create(display_name="민\u3164트\uffa0")
        self.assertEqual(created.status_code, 201)
        self.assertEqual(created.json()["display_name"], "민트")
        rejected = self.unsafe(self.browser.patch, ME_URL, {"display_name": "\u2800\u2800"})
        self.assertEqual(rejected.status_code, 400)
        renamed = self.unsafe(self.browser.patch, ME_URL, {"display_name": "New\u115f name"})
        self.assertEqual(renamed.status_code, 200)
        self.assertEqual(renamed.json()["display_name"], "New name")

    def test_casefolded_name_can_expand_to_96_characters(self):
        value = "ΐ" * 32
        response = self.create(display_name=value)
        self.assertEqual(response.status_code, 201)
        player = Player.objects.get()
        self.assertEqual(player.display_name, value)
        self.assertEqual(player.display_name_norm, value.casefold())
        self.assertEqual(len(player.display_name_norm), 96)

    def test_cookie_swap_after_me_requires_confirmation_before_rename_or_run(self):
        self.create(display_name="First")
        first = self.get_me().json()
        second = self.create(display_name="Second").json()
        before = list(Player.objects.order_by("pk").values())
        for method, path in ((self.browser.patch, ME_URL), (self.browser.post, "/api/scores/runs/")):
            for wrong_id in (first["player_id"], None, ""):
                data = {"expected_player_id": wrong_id, "display_name": "Wrong"}
                with self.subTest(path=path, expected=wrong_id):
                    self.assert_csrf_failed(self.unsafe(method, path, data, token=None))
                    response = self.unsafe(method, path, data)
                    self.assertEqual(response.status_code, 409)
                    self.assertEqual(response.json(), {"code": "player_changed"})
                    self.assertNotIn(CREDENTIAL_COOKIE, response.cookies)

        self.assertEqual(list(Player.objects.order_by("pk").values()), before)
        self.assertFalse(PlayerNameChange.objects.exists())
        self.assertFalse(ScoreRun.objects.exists())
        self.assertEqual(self.get_me().json(), second)
        confirmed = {"expected_player_id": second["player_id"]}
        renamed = self.unsafe(self.browser.patch, ME_URL, {**confirmed, "display_name": "Confirmed"})
        self.assertEqual(renamed.status_code, 200)
        self.assertEqual(renamed.json(), {**second, "display_name": "Confirmed"})
        self.assertEqual(PlayerNameChange.objects.get().old_name, "Second")
        self.assertEqual(self.unsafe(self.browser.post, "/api/scores/runs/", confirmed).status_code, 201)
        self.assertEqual(str(ScoreRun.objects.get().player_id), second["player_id"])

    def test_expected_player_id_cannot_authenticate_a_write(self):
        player = self.create().json()
        del self.browser.cookies[CREDENTIAL_COOKIE]
        data = {"expected_player_id": player["player_id"], "display_name": "Wrong"}
        for method, path in ((self.browser.patch, ME_URL), (self.browser.post, "/api/scores/runs/")):
            self.assert_auth_error(self.unsafe(method, path, data), "credential_missing")
        self.assertFalse(PlayerNameChange.objects.exists())
        self.assertFalse(ScoreRun.objects.exists())

    def test_name_change_retains_tag_records_history_and_is_limited_to_one_per_day(self):
        with patch("django.utils.timezone.now", return_value=NOW):
            issued = self.create()
            updated = self.unsafe(self.browser.patch, ME_URL, {"display_name": "민트 슬라임"})
        self.assertEqual(updated.status_code, 200)
        self.assertEqual(
            updated.json(), {**issued.json(), "display_name": "민트 슬라임"}
        )
        with patch("django.utils.timezone.now", return_value=NOW + timedelta(hours=12)):
            invalid = self.unsafe(self.browser.patch, ME_URL, {"display_name": ""})
            limited = self.unsafe(self.browser.patch, ME_URL, {"display_name": "Other"})
            unchanged = self.unsafe(self.browser.patch, ME_URL, {"display_name": "민트　슬라임"})
        self.assertEqual(invalid.status_code, 400)
        self.assertEqual(limited.status_code, 429)
        self.assertEqual(limited.json(), {"code": "throttled"})
        self.assertEqual(int(limited["Retry-After"]), 12 * 3600)
        self.assertEqual(unchanged.json(), updated.json())
        self.assertEqual(PlayerNameChange.objects.count(), 1)

        with patch("django.utils.timezone.now", return_value=NOW + timedelta(days=1)):
            response = self.unsafe(self.browser.patch, ME_URL, {"display_name": "Ｎext"})
            self.assertEqual(self.get_me().json(), response.json())
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {**issued.json(), "display_name": "Next"})
        self.assertEqual(Player.objects.get().display_name_norm, "next")
        changes = PlayerNameChange.objects.order_by("changed_at").values_list("old_name", "new_name")
        self.assertEqual(list(changes), [("Player", "민트 슬라임"), ("민트 슬라임", "Next")])

    @override_settings(REST_FRAMEWORK={**settings.REST_FRAMEWORK, "NUM_PROXIES": 1})
    @patch.object(PlayerCreateThrottle, "rate", "1/hour", create=True)
    def test_issue_throttle_uses_proxy_count_and_returns_retry_after(self):
        def create_from_forwarded_for(forwarded_for):
            return self.unsafe(
                self.browser.post, CREATE_URL, {}, HTTP_X_FORWARDED_FOR=forwarded_for
            )

        self.assertEqual(create_from_forwarded_for("192.0.2.1, 203.0.113.1").status_code, 201)
        limited = create_from_forwarded_for("192.0.2.2, 203.0.113.1")
        self.assertEqual(limited.status_code, 429)
        self.assertEqual(limited.json(), {"code": "throttled"})
        self.assertGreater(int(limited["Retry-After"]), 0)
        self.assertEqual(create_from_forwarded_for("203.0.113.2").status_code, 201)
        self.assertEqual(Player.objects.count(), 2)

    @patch.object(PlayerCreateThrottle, "rate", "1/hour", create=True)
    def test_non_post_to_issuance_does_not_consume_throttle(self):
        self.assertEqual(self.browser.get(CREATE_URL, secure=True).status_code, 405)
        self.assertEqual(self.browser.options(CREATE_URL, secure=True).status_code, 200)
        self.assertEqual(self.create().status_code, 201)
        self.assertEqual(self.browser.get(CREATE_URL, secure=True).status_code, 405)
        self.assertEqual(self.create().status_code, 429)

    @override_settings(REST_FRAMEWORK={**settings.REST_FRAMEWORK, "NUM_PROXIES": 0})
    @patch.object(PlayerCreateThrottle, "rate", "1/hour", create=True)
    def test_untrusted_forwarded_headers_cannot_reset_the_peer_limit(self):
        def issue(peer, forwarded):
            return self.unsafe(
                self.browser.post, CREATE_URL, {}, REMOTE_ADDR=peer, HTTP_X_FORWARDED_FOR=forwarded
            )

        self.assertEqual(issue("192.0.2.1", "203.0.113.1").status_code, 201)
        self.assertEqual(issue("192.0.2.1", "203.0.113.2").status_code, 429)
        self.assertEqual(issue("192.0.2.2", "203.0.113.1").status_code, 201)

    @patch("players.views.generate_public_tag", side_effect=["111111", "222222"])
    def test_public_tag_collision_retries_without_reusing_an_existing_player(self, generate_tag):
        existing = Player.objects.create(public_tag="111111")

        response = self.create()

        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()["public_tag"], "222222")
        self.assertEqual(generate_tag.call_count, 2)
        self.assertFalse(existing.credentials.exists())

    @patch("players.views.generate_public_tag", return_value="111111")
    def test_persistent_tag_collision_fails_without_leaving_partial_records(self, generate_tag):
        Player.objects.create(public_tag="111111")

        response = self.create()

        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json(), {"code": "public_tag_unavailable"})
        self.assertEqual(generate_tag.call_count, 8)
        self.assertEqual(Player.objects.count(), 1)
        self.assertFalse(PlayerCredential.objects.exists())

    def test_legacy_scores_event_and_account_views_keep_their_authentication(self):
        self.create()
        score = self.unsafe(
            self.browser.post, "/api/scores/", {"nickname": "Legacy", "score": 99}, token=None
        )
        self.assertEqual(score.status_code, 201)
        self.assertEqual(ScoreAttempt.objects.get().nickname, "Legacy")
        self.assertNotIn(CREDENTIAL_COOKIE, score.cookies)

        for path in ("/auth/me/", "/api/events/current/"):
            response = self.browser.get(path, secure=True)
            self.assertEqual(response.status_code, 200)
            self.assertFalse(response.json()["authenticated"])
            self.assertNotIn(CREDENTIAL_COOKIE, response.cookies)

        user = get_user_model().objects.create_user(username="linked-account")
        GoogleAccount.objects.create(user=user, google_sub="sub-for-test", event_nickname="Linked")
        self.browser.force_login(user)
        for path in ("/auth/me/", "/api/events/current/"):
            response = self.browser.get(path, secure=True)
            self.assertTrue(response.json()["authenticated"])
            self.assertEqual(response.json()["nickname"], "Linked")
        logout = self.unsafe(self.browser.post, "/auth/logout/", {}, token=None)
        self.assertEqual(logout.status_code, 403)
        self.assertTrue(logout["Content-Type"].startswith("text/html"))


class PlayerCleanupTests(TestCase):
    def test_purge_removes_only_old_orphans_and_their_credentials(self):
        with patch("django.utils.timezone.now", return_value=NOW - timedelta(days=30)):
            orphan = Player.objects.create(public_tag="111111")
            other_orphan = Player.objects.create(public_tag="222222")
            renamed = Player.objects.create(public_tag="333333")
            legacy = Player.objects.create(public_tag="444444", is_legacy=True)
            banned = Player.objects.create(public_tag="555555", is_banned=True)
            played = Player.objects.create(public_tag="777777")
            device = PlayerCredential.objects.create(
                player=played, secret_hash="b" * 64, expires_at=NOW + timedelta(days=1)
            )
            ScoreRun.objects.create(
                player=played, credential=device, issued_at=played.created_at,
                expires_at=played.created_at + timedelta(hours=6),
            )
        with patch("django.utils.timezone.now", return_value=NOW - timedelta(days=29)):
            recent = Player.objects.create(public_tag="666666")
        credential = PlayerCredential.objects.create(
            player=orphan, secret_hash="a" * 64, expires_at=NOW + timedelta(days=1)
        )
        PlayerNameChange.objects.create(player=renamed, old_name="Player", new_name="Renamed")

        stdout = StringIO()
        with patch("django.utils.timezone.now", return_value=NOW):
            call_command("purge_orphan_players", stdout=stdout)

        self.assertIn("Purged 2", stdout.getvalue())
        self.assertCountEqual(
            Player.objects.values_list("pk", flat=True),
            [renamed.pk, legacy.pk, banned.pk, recent.pk, played.pk],
        )
        self.assertFalse(PlayerCredential.objects.filter(pk=credential.pk).exists())
        self.assertFalse(Player.objects.filter(pk=other_orphan.pk).exists())


class PlayerSettingsCheckTests(TestCase):
    def test_proxy_warning_only_applies_when_new_path_is_enabled_without_trusted_proxies(self):
        for enabled, proxies, expected_warning in ((True, 0, True), (False, 0, False), (True, 1, False)):
            with self.subTest(enabled=enabled, proxies=proxies):
                with self.settings(
                    SCORES_NEW_PATH_ENABLED=enabled,
                    REST_FRAMEWORK={**settings.REST_FRAMEWORK, "NUM_PROXIES": proxies},
                ):
                    warning_ids = {message.id for message in run_checks()}
                self.assertEqual("players.W001" in warning_ids, expected_warning)
