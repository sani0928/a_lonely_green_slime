from collections.abc import Mapping
from datetime import timedelta
from secrets import choice, token_urlsafe
from unicodedata import category, normalize

from django.conf import settings
from django.db import transaction
from django.http import JsonResponse
from django.middleware.csrf import get_token
from django.utils import timezone
from django.utils.cache import add_never_cache_headers
from django.utils.decorators import method_decorator
from django.views.csrf import csrf_failure as django_csrf_failure
from django.views.decorators.cache import never_cache
from django.views.decorators.csrf import csrf_protect, ensure_csrf_cookie
from django.views.decorators.debug import sensitive_variables
from django.views.decorators.http import require_safe
from rest_framework import status
from rest_framework.exceptions import APIException, PermissionDenied, Throttled
from rest_framework.renderers import JSONRenderer
from rest_framework.response import Response
from rest_framework.views import APIView

from .authentication import (
    CREDENTIAL_COOKIE,
    CREDENTIAL_LIFETIME,
    PlayerCredentialAuthentication,
    hash_secret,
    refresh_credential,
    set_credential_cookie,
)
from .models import Player, PlayerCredential, PlayerNameChange
from .throttles import PlayerCreateThrottle


TAG_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
TAG_LENGTH = 6
TAG_ATTEMPTS = 8
NAME_CHANGE_INTERVAL = timedelta(days=1)
INVISIBLE_NAME_CHARACTERS = frozenset("\u115f\u1160\u3164\uffa0\u2800")


@never_cache
@require_safe
@ensure_csrf_cookie
def csrf_token(request):
    return JsonResponse({
        "csrf_token": get_token(request),
        "scores_new_path_enabled": settings.SCORES_NEW_PATH_ENABLED,
    })


def csrf_failure(request, reason=""):
    if request.resolver_match and request.resolver_match.namespace in {"players", "score_runs"}:
        response = JsonResponse({"code": "csrf_failed"}, status=403)
        add_never_cache_headers(response)
        return response
    return django_csrf_failure(request, reason=reason)


def player_data(player):
    return {
        "player_id": str(player.pk),
        "public_tag": player.public_tag,
        "display_name": player.display_name,
    }


def normalized_name(data, *, allow_default=False):
    if not isinstance(data, Mapping):
        return None
    value = data.get("display_name", "" if allow_default else None)
    if not isinstance(value, str):
        return None
    if allow_default and not value.strip():
        return "Player"
    value = "".join(
        char for char in normalize("NFKC", value)
        if category(char) not in {"Cc", "Cf"} and char not in INVISIBLE_NAME_CHARACTERS
    )
    value = " ".join(value.split())
    has_hangul = any(
        "\u1100" <= char <= "\u11ff"
        or "\u3131" <= char <= "\u318e"
        or "\ua960" <= char <= "\ua97f"
        or "\uac00" <= char <= "\ud7ff"
        for char in value
    )
    if len(value) > (20 if has_hangul else 32) or any(category(char) == "Cs" for char in value):
        return None
    if sum(category(char)[0] in "LNPS" for char in value) >= 2:
        return value
    return None


def generate_public_tag():
    return "".join(choice(TAG_ALPHABET) for _ in range(TAG_LENGTH))


class PublicTagUnavailable(APIException):
    status_code = status.HTTP_503_SERVICE_UNAVAILABLE


class PlayerChanged(APIException):
    status_code = status.HTTP_409_CONFLICT


class PlayerAPIView(APIView):
    authentication_classes = (PlayerCredentialAuthentication,)
    renderer_classes = (JSONRenderer,)
    paused_methods = ()
    check_player_methods = ()
    requires_new_path = False
    refresh_credential_on_success = True

    @method_decorator(never_cache)
    def dispatch(self, request, *args, **kwargs):
        if request.method in self.paused_methods and settings.SCORES_WRITES_PAUSED:
            return JsonResponse({"code": "writes_paused"}, status=503)
        if request.method == "POST" and self.requires_new_path and not settings.SCORES_NEW_PATH_ENABLED:
            return JsonResponse({"code": "not_found"}, status=404)
        return self.csrf_dispatch(request, *args, **kwargs)

    # DRF's as_view() is CSRF-exempt, so protect the inner dispatch.
    @method_decorator(csrf_protect)
    def csrf_dispatch(self, request, *args, **kwargs):
        return super().dispatch(request, *args, **kwargs)

    def check_permissions(self, request):
        super().check_permissions(request)
        if request.method in self.check_player_methods:
            # Optional precondition for newer clients. Authentication has already
            # resolved the cookie, and no throttle or write has run yet.
            data = request.data
            if isinstance(data, Mapping) and "expected_player_id" in data:
                if data["expected_player_id"] != str(request.user.pk):
                    raise PlayerChanged({"code": "player_changed"})

    def handle_exception(self, exc):
        response = super().handle_exception(exc)
        if isinstance(exc, Throttled):
            response.data = {"code": "throttled"}
        return response

    def finalize_response(self, request, response, *args, **kwargs):
        response = super().finalize_response(request, response, *args, **kwargs)
        if (
            200 <= response.status_code < 300
            and self.refresh_credential_on_success
            and not settings.SCORES_WRITES_PAUSED
            and request.method != "DELETE"
            and request.auth is not None
            and refresh_credential(request.auth)
        ):
            set_credential_cookie(response, request.COOKIES[CREDENTIAL_COOKIE])
        return response


class PlayerCreateView(PlayerAPIView):
    authentication_classes = ()
    throttle_classes = (PlayerCreateThrottle,)
    paused_methods = ("POST",)
    requires_new_path = True

    @sensitive_variables("secret")
    @transaction.atomic
    def post(self, request):
        name = normalized_name(request.data, allow_default=True)
        if name is None:
            return Response({"code": "invalid_display_name"}, status=status.HTTP_400_BAD_REQUEST)

        now = timezone.now()
        for _ in range(TAG_ATTEMPTS):
            player, created = Player.objects.get_or_create(
                public_tag=generate_public_tag(),
                defaults={
                    "display_name": name,
                    "display_name_norm": name.casefold(),
                    "last_seen_at": now,
                },
            )
            if created:
                break
        else:
            raise PublicTagUnavailable({"code": "public_tag_unavailable"})

        secret = token_urlsafe(32)
        credential = PlayerCredential.objects.create(
            player=player,
            secret_hash=hash_secret(secret),
            last_used_at=now,
            expires_at=now + CREDENTIAL_LIFETIME,
        )
        response = Response(player_data(player), status=status.HTTP_201_CREATED)
        set_credential_cookie(response, f"{credential.pk}.{secret}")
        return response


class PlayerMeView(PlayerAPIView):
    paused_methods = ("PATCH",)
    check_player_methods = ("PATCH",)

    def get(self, request):
        return Response(player_data(request.user))

    @transaction.atomic
    def patch(self, request):
        name = normalized_name(request.data)
        if name is None:
            return Response({"code": "invalid_display_name"}, status=status.HTTP_400_BAD_REQUEST)

        player = Player.objects.select_for_update().get(pk=request.user.pk)
        if player.is_banned:
            raise PermissionDenied({"code": "player_banned"})
        if name == player.display_name:
            return Response(player_data(player))

        now = timezone.now()
        latest = player.name_changes.order_by("-changed_at").first()
        if latest is not None:
            remaining = (latest.changed_at + NAME_CHANGE_INTERVAL - now).total_seconds()
            if remaining > 0:
                raise Throttled(wait=remaining)

        PlayerNameChange.objects.create(
            player=player, old_name=player.display_name, new_name=name, changed_at=now
        )
        player.display_name = name
        player.display_name_norm = name.casefold()
        player.save(update_fields=["display_name", "display_name_norm"])
        return Response(player_data(player))


class PlayerCredentialView(PlayerAPIView):
    paused_methods = ("DELETE",)

    def delete(self, request):
        PlayerCredential.objects.filter(pk=request.auth.pk, revoked_at__isnull=True).update(
            revoked_at=timezone.now(), revoke_reason="device_revoked"
        )
        response = Response(status=status.HTTP_204_NO_CONTENT)
        set_credential_cookie(response, "", max_age=0)
        return response
