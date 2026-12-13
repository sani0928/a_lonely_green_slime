from django.db import migrations

from scores.backfill import backfill, reverse_backfill


def forwards(apps, schema_editor):
    result = backfill(apps, schema_editor.connection.alias, automatic=True)
    if result.get("deferred"):
        print("Legacy backfill deferred. Run manage.py backfill_legacy_players separately.")


def backwards(apps, schema_editor):
    print("Legacy backfill rollback", reverse_backfill(apps, schema_editor.connection.alias))


class Migration(migrations.Migration):
    atomic = False
    dependencies = [("scores", "0005_player_run"), ("players", "0001_initial")]
    operations = [migrations.RunPython(forwards, backwards)]
