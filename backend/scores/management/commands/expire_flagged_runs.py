from datetime import timedelta

from django.core.management.base import BaseCommand
from django.utils import timezone

from scores.models import ScoreRun
from scores.services import FLAGGED_REVIEW_WINDOW, review_flagged_run


class Command(BaseCommand):
    help = "Reject runs flagged for 14 days and clear evidence 180 days after the decision."

    def handle(self, *args, **options):
        now = timezone.now()
        cutoff = now - FLAGGED_REVIEW_WINDOW
        pending = ScoreRun.objects.filter(status=ScoreRun.Status.FLAGGED, decided_at__lte=cutoff)
        expired = 0
        while ids := list(pending.values_list("pk", flat=True)[:250]):
            expired += sum(review_flagged_run(pk, approve=False, cutoff=cutoff) for pk in ids)
        cleared = ScoreRun.objects.filter(
            decided_at__lte=now - timedelta(days=180)
        ).exclude(evidence={}).update(evidence={})
        self.stdout.write(f"Rejected {expired} flagged runs. Cleared evidence for {cleared} runs.")
