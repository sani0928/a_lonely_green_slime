import uuid

from django.db import models
from django.utils import timezone


class Player(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    public_tag = models.CharField(max_length=6, unique=True, editable=False)
    display_name = models.CharField(max_length=32, default="Player")
    display_name_norm = models.TextField(default="player", db_index=True)
    is_legacy = models.BooleanField(default=False)
    legacy_nickname = models.CharField(max_length=32, null=True)
    legacy_batch = models.CharField(max_length=32, null=True)
    legacy_modified = models.BooleanField(default=False)
    is_banned = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)
    last_seen_at = models.DateTimeField(default=timezone.now)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["legacy_nickname"],
                condition=models.Q(is_legacy=True),
                name="player_unique_legacy_nickname",
            )
        ]

    @property
    def is_authenticated(self):
        return True

    def __str__(self):
        return f"{self.display_name} #{self.public_tag}"


class PlayerCredential(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    player = models.ForeignKey(Player, on_delete=models.CASCADE, related_name="credentials")
    secret_hash = models.CharField(max_length=64, unique=True, editable=False)
    created_at = models.DateTimeField(auto_now_add=True)
    last_used_at = models.DateTimeField(default=timezone.now)
    expires_at = models.DateTimeField()
    revoked_at = models.DateTimeField(null=True, blank=True)
    revoke_reason = models.CharField(max_length=32, blank=True)


class PlayerNameChange(models.Model):
    player = models.ForeignKey(Player, on_delete=models.CASCADE, related_name="name_changes")
    old_name = models.CharField(max_length=32)
    new_name = models.CharField(max_length=32)
    changed_at = models.DateTimeField(default=timezone.now)

    class Meta:
        indexes = [models.Index(fields=["player", "-changed_at"], name="player_name_latest_idx")]
