from django.conf import settings
from django.core.checks import Warning, register


@register()
def check_player_throttle_proxy_count(app_configs, **kwargs):
    if settings.SCORES_NEW_PATH_ENABLED and settings.REST_FRAMEWORK.get("NUM_PROXIES", 0) == 0:
        return [
            Warning(
                "Player issuance uses the direct peer IP with NUM_PROXIES=0.",
                hint="Set NUM_PROXIES to the number of trusted proxies when deploying behind a proxy.",
                id="players.W001",
            )
        ]
    return []
