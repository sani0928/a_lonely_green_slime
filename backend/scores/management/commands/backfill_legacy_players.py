from django.apps import apps
from django.core.management.base import BaseCommand, CommandError
from django.db import DEFAULT_DB_ALIAS, connections

from scores.backfill import BATCH_SIZE, BackfillBusy, backfill


class Command(BaseCommand):
    help = "Link legacy attempts and best scores in resumable nickname batches."

    def add_arguments(self, parser):
        parser.add_argument("--database", default=DEFAULT_DB_ALIAS, choices=connections)
        parser.add_argument("--batch-size", type=int, default=BATCH_SIZE)

    def handle(self, *args, **options):
        size = options["batch_size"]
        if size < 1:
            raise CommandError("--batch-size must be positive.")
        try:
            counts = backfill(apps, options["database"], batch_size=size)
        except BackfillBusy as exc:
            raise CommandError(str(exc)) from exc
        return " ".join(f"{key}={value}" for key, value in counts.items())
