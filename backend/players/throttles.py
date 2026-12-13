from hashlib import sha256

from django.core.cache import caches
from rest_framework.throttling import SimpleRateThrottle


class PlayerCreateThrottle(SimpleRateThrottle):
    scope = "player_create"

    @property
    def cache(self):
        return caches["player_throttles"]

    def get_cache_key(self, request, view):
        ident = sha256((self.get_ident(request) or "").encode()).hexdigest()
        return self.cache_format % {"scope": self.scope, "ident": ident}
