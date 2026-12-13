from django.contrib import admin
from django.db import transaction

from .models import Score, ScoreAttempt, ScoreRun
from .services import review_flagged_run


class LegacyScoreAdmin(admin.ModelAdmin):
    """Preserve manual legacy edits without bypassing the run review transaction."""
    readonly_fields = ("player",)

    @staticmethod
    def _linked(obj):
        return obj is not None and (obj.player_id is not None or getattr(obj, "run_id", None) is not None)

    def has_change_permission(self, request, obj=None):
        return not self._linked(obj) and super().has_change_permission(request, obj)

    def has_delete_permission(self, request, obj=None):
        return not self._linked(obj) and super().has_delete_permission(request, obj)


@admin.register(Score)
class ScoreAdmin(LegacyScoreAdmin):
    list_display = ("nickname", "score", "created_at", "last_played_at")
    list_filter = ("created_at", "last_played_at")


@admin.register(ScoreAttempt)
class ScoreAttemptAdmin(LegacyScoreAdmin):
    readonly_fields = ("player", "run", "status")
    list_display = ("nickname", "score", "play_seconds", "played_at", "status")
    list_filter = ("status", "played_at")
    search_fields = ("nickname",)


@admin.register(ScoreRun)
class ScoreRunAdmin(admin.ModelAdmin):
    list_display = ("id", "player", "status", "reason_code", "decided_at")
    list_select_related = ("player",)
    list_filter = ("status", "reason_code", "decided_at")
    search_fields = ("player__public_tag", "player__display_name_norm")
    actions = ("approve_flagged", "reject_flagged")

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False

    def has_review_permission(self, request):
        return request.user.has_perm("scores.change_scorerun")

    def _review(self, request, queryset, *, approve):
        runs = queryset.filter(status=ScoreRun.Status.FLAGGED).select_related(None).only("id")
        message = "Approved flagged run." if approve else "Rejected flagged run."
        count = 0
        for run in runs:
            with transaction.atomic():
                if review_flagged_run(run.pk, approve=approve):
                    self.log_change(request, run, message)
                    count += 1
        self.message_user(request, f"Reviewed {count} flagged runs. Expired or already reviewed runs are skipped.")

    @admin.action(permissions=["review"], description="Approve selected flagged runs")
    def approve_flagged(self, request, queryset):
        self._review(request, queryset, approve=True)

    @admin.action(permissions=["review"], description="Reject selected flagged runs")
    def reject_flagged(self, request, queryset):
        self._review(request, queryset, approve=False)
