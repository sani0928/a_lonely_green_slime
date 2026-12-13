from django.urls import include, path
from . import views


score_run_patterns = [
    path("", views.ScoreRunIssueView.as_view(), name="issue"),
    path("<uuid:run_id>/submit/", views.ScoreRunSubmitView.as_view(), name="submit"),
]

urlpatterns = [
    path("", views.score_list),
    path("runs/", include((score_run_patterns, "score_runs"))),
]
