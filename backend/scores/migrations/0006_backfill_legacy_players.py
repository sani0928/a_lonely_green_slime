from django.conf import settings
from django.db import migrations

from scores.backfill import backfill, reverse_backfill


def forwards(apps, schema_editor):
    # preDeploy runs while old workers can still save a stale Score by PK.
    # With live legacy traffic, defer even small tables until those workers drain.
    if settings.SCORES_LEGACY_WRITES and not settings.SCORES_WRITES_PAUSED:
        print("Legacy writes enabled. Run backfill_legacy_players after old workers drain.")
        return
    result = backfill(apps, schema_editor.connection.alias, automatic=True)
    if result.get("deferred"):
        print("Legacy backfill deferred. Run manage.py backfill_legacy_players separately.")


def backwards(apps, schema_editor):
    print("Legacy backfill rollback", reverse_backfill(apps, schema_editor.connection.alias))


class Migration(migrations.Migration):
    atomic = False
    dependencies = [("scores", "0005_player_run"), ("players", "0001_initial")]
    operations = [migrations.RunPython(forwards, backwards)]
