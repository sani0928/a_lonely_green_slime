from hashlib import sha256

from django.core.cache import caches
from rest_framework.throttling import SimpleRateThrottle


class RankingThrottle(SimpleRateThrottle):
    def allow_request(self, request, view):
        return request.method != "POST" or super().allow_request(request, view)

    @property
    def cache(self):
        return caches["player_throttles"]


class PlayerCreateThrottle(RankingThrottle):
    scope = "player_create"

    def get_cache_key(self, request, view):
        ident = sha256((self.get_ident(request) or "").encode()).hexdigest()
        return self.cache_format % {"scope": self.scope, "ident": ident}
