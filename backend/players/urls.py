from django.urls import path

from . import views


app_name = "players"
urlpatterns = [
    path("", views.PlayerCreateView.as_view(), name="create"),
    path("csrf/", views.csrf_token, name="csrf"),
    path("me/", views.PlayerMeView.as_view(), name="me"),
    path("me/credential", views.PlayerCredentialView.as_view(), name="revoke"),
]
