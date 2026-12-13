from django.contrib import admin
from django.db import transaction
from django.utils import timezone

from .models import Player, PlayerCredential, PlayerNameChange


@admin.register(Player)
class PlayerAdmin(admin.ModelAdmin):
    list_display = ("public_tag", "display_name", "is_legacy", "is_banned", "last_seen_at")
    search_fields = ("public_tag", "display_name_norm")
    list_filter = ("is_legacy", "is_banned")
    actions = ("ban_selected",)

    def has_ban_permission(self, request):
        return super().has_change_permission(request)

    @admin.action(permissions=["ban"], description="Ban selected players")
    @transaction.atomic
    def ban_selected(self, request, queryset):
        queryset.filter(is_legacy=True).update(legacy_modified=True)
        count = queryset.filter(is_banned=False).update(is_banned=True)
        self.message_user(request, f"Banned {count} players.")

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(PlayerCredential)
class PlayerCredentialAdmin(admin.ModelAdmin):
    list_display = ("id", "player", "last_used_at", "expires_at", "revoked_at")
    list_select_related = ("player",)
    readonly_fields = (
        "id", "player", "created_at", "last_used_at", "expires_at", "revoked_at", "revoke_reason"
    )
    fields = readonly_fields
    actions = ("revoke_selected",)

    def has_add_permission(self, request):
        return False

    def has_delete_permission(self, request, obj=None):
        return False

    @admin.action(permissions=["change"], description="Revoke selected player credentials")
    @transaction.atomic
    def revoke_selected(self, request, queryset):
        active = queryset.filter(revoked_at__isnull=True)
        Player.objects.filter(is_legacy=True, pk__in=active.values("player_id")).update(legacy_modified=True)
        count = active.update(
            revoked_at=timezone.now(), revoke_reason="admin_revoked"
        )
        self.message_user(request, f"Revoked {count} player credentials.")


@admin.register(PlayerNameChange)
class PlayerNameChangeAdmin(admin.ModelAdmin):
    list_display = ("player", "old_name", "new_name", "changed_at")
    list_select_related = ("player",)

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
