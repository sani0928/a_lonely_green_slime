from datetime import timedelta
from hashlib import sha256
from hmac import compare_digest
from uuid import UUID

from django.db import transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables
from rest_framework.authentication import BaseAuthentication
from rest_framework.exceptions import AuthenticationFailed, PermissionDenied

from .models import Player, PlayerCredential


CREDENTIAL_COOKIE = "als_player"
CREDENTIAL_LIFETIME = timedelta(days=180)
CREDENTIAL_REFRESH_INTERVAL = timedelta(days=1)


@sensitive_variables("secret")
def hash_secret(secret):
    return sha256(secret.encode("utf-8")).hexdigest()


@sensitive_variables("value")
def set_credential_cookie(response, value, *, max_age=int(CREDENTIAL_LIFETIME.total_seconds())):
    response.set_cookie(
        CREDENTIAL_COOKIE,
        value,
        max_age=max_age,
        path="/",
        secure=True,
        httponly=True,
        samesite="Lax",
    )


class PlayerCredentialAuthentication(BaseAuthentication):
    def authenticate_header(self, request):
        return "Player"

    @sensitive_variables("value", "secret")
    def authenticate(self, request):
        value = request.COOKIES.get(CREDENTIAL_COOKIE)
        if value is None:
            raise AuthenticationFailed({"code": "credential_missing"})

        try:
            credential_id, secret = value.split(".", 1)
            credential_id = UUID(credential_id)
        except ValueError:
            raise AuthenticationFailed({"code": "credential_invalid"}) from None
        if len(secret) != 43 or not secret.isascii():
            raise AuthenticationFailed({"code": "credential_invalid"})

        credential = (
            PlayerCredential.objects.select_related("player").filter(pk=credential_id).first()
        )
        if credential is None or not compare_digest(credential.secret_hash, hash_secret(secret)):
            raise AuthenticationFailed({"code": "credential_invalid"})
        # Only after proof of possession: 403 prevents automatic reissuance,
        # even when a moderator has also revoked this device.
        if credential.player.is_banned:
            raise PermissionDenied({"code": "player_banned"})
        if credential.revoked_at is not None:
            raise AuthenticationFailed({"code": "credential_invalid"})
        if credential.expires_at <= timezone.now():
            raise AuthenticationFailed({"code": "credential_expired"})
        return credential.player, credential


def refresh_credential(credential):
    now = timezone.now()
    refresh_before = now - CREDENTIAL_REFRESH_INTERVAL
    if credential.last_used_at > refresh_before:
        return False

    with transaction.atomic():
        updated = PlayerCredential.objects.filter(
            pk=credential.pk,
            last_used_at__lte=refresh_before,
            expires_at__gt=now,
            revoked_at__isnull=True,
            player__is_banned=False,
        ).update(last_used_at=now, expires_at=now + CREDENTIAL_LIFETIME)
        if updated:
            Player.objects.filter(pk=credential.player_id, last_seen_at__lt=now).update(
                last_seen_at=now
            )
    return bool(updated)
