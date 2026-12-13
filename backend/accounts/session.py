from django.contrib.sessions.models import Session
from django.utils import timezone


def remaining_session_ms(request):
    # get_expiry_age() defaults to the full cookie lifetime even for an old
    # session. Use the actual expiry of this project's DB-backed session.
    expiry = (
        Session.objects.filter(session_key=request.session.session_key)
        .values_list("expire_date", flat=True)
        .first()
    )
    return max(0, int((expiry - timezone.now()).total_seconds() * 1000)) if expiry else 0
