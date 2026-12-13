import uuid

from django.db import models
from django.db.models import Q


class ScoreRun(models.Model):
    class Status(models.TextChoices):
        ISSUED = "issued"
        ACCEPTED = "accepted"
        FLAGGED = "flagged"
        REJECTED = "rejected"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    player = models.ForeignKey("players.Player", on_delete=models.PROTECT)
    credential = models.ForeignKey("players.PlayerCredential", on_delete=models.PROTECT)
    issued_at = models.DateTimeField()
    expires_at = models.DateTimeField()
    status = models.CharField(max_length=8, choices=Status.choices, default=Status.ISSUED)
    decided_at = models.DateTimeField(null=True)
    reason_code = models.CharField(max_length=32, blank=True)
    evidence = models.JSONField(default=dict, blank=True)
    request_digest = models.CharField(max_length=64, blank=True)
    receipt_status = models.PositiveSmallIntegerField(null=True)
    receipt_body = models.JSONField(null=True)
    client_version = models.CharField(max_length=32, blank=True)
    seed = models.CharField(max_length=64, blank=True)


class Score(models.Model):
    nickname = models.CharField(max_length=32)
    score = models.IntegerField()
    created_at = models.DateTimeField(auto_now_add=True)
    last_played_at = models.DateTimeField(auto_now=True, db_index=True)
    player = models.ForeignKey("players.Player", on_delete=models.PROTECT, null=True, blank=True)

    class Meta:
        ordering = ["-score", "-last_played_at"]
        constraints = [
            models.UniqueConstraint(
                fields=["player"], condition=Q(player__isnull=False), name="score_unique_player"
            )
        ]


class ScoreAttemptQuerySet(models.QuerySet):
    def public(self):
        accepted = ScoreAttempt.Status.ACCEPTED
        legacy = Q(run__isnull=True) & (Q(status__isnull=True) | Q(status=accepted))
        new_path = Q(run__isnull=False, status=accepted)
        return self.filter((legacy | new_path) & (Q(player__isnull=True) | Q(player__is_banned=False)))


class ScoreAttempt(models.Model):
    class Status(models.TextChoices):
        ACCEPTED = "accepted"
        FLAGGED = "flagged"

    nickname = models.CharField(max_length=32, db_index=True)
    score = models.IntegerField(db_index=True)
    play_seconds = models.FloatField(null=True, blank=True)
    played_at = models.DateTimeField(auto_now_add=True, db_index=True)
    player = models.ForeignKey("players.Player", on_delete=models.PROTECT, null=True, blank=True)
    run = models.OneToOneField(ScoreRun, on_delete=models.PROTECT, null=True, blank=True)
    status = models.CharField(max_length=8, choices=Status.choices, null=True, blank=True)

    objects = ScoreAttemptQuerySet.as_manager()

    class Meta:
        ordering = ["-score", "-played_at"]
        indexes = [
            models.Index(fields=["played_at", "-score"]),
            models.Index(fields=["nickname", "played_at"]),
        ]
