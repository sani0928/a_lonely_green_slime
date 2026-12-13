from django.contrib.sessions.models import Session
from django.utils import timezone


def session_timing(request):
    # get_expiry_age() defaults to the full cookie lifetime even for an old
    # session. Use the actual expiry of this project's DB-backed session.
    expiry = (
        Session.objects.filter(session_key=request.session.session_key)
        .values_list("expire_date", flat=True)
        .first()
    )
    checked_at = timezone.now()
    return {
        "session_checked_at_ms": int(checked_at.timestamp() * 1000),
        "session_remaining_ms": max(0, int((expiry - checked_at).total_seconds() * 1000)) if expiry else 0,
    }
