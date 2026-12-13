from datetime import timedelta

from django.apps import apps
from django.core.management.base import BaseCommand
from django.db import transaction
from django.db.models import Exists, OuterRef
from django.utils import timezone

from players.models import Player, PlayerNameChange


class Command(BaseCommand):
    help = "Delete players at least 30 days old who have no recorded runs or name changes."

    def handle(self, *args, **options):
        cutoff = timezone.now() - timedelta(days=30)
        candidates = Player.objects.filter(
            created_at__lte=cutoff, is_legacy=False, is_banned=False
        ).filter(~Exists(PlayerNameChange.objects.filter(player_id=OuterRef("pk"))))

        # ScoreRun is installed by the next ranking migration.
        try:
            score_run = apps.get_model("scores", "ScoreRun")
        except LookupError:
            pass
        else:
            candidates = candidates.filter(
                ~Exists(score_run.objects.filter(player_id=OuterRef("pk")))
            )

        count = 0
        for player_id in list(candidates.values_list("pk", flat=True)):
            with transaction.atomic():
                player = Player.objects.select_for_update().filter(pk=player_id).first()
                if player is not None and candidates.filter(pk=player_id).exists():
                    player.delete()
                    count += 1
        self.stdout.write(self.style.SUCCESS(f"Purged {count} orphan players."))
