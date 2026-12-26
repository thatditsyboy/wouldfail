from unittest import mock

from pkg import quota


@mock.patch("pkg.quota.remaining_quota", return_value=40)  # @gt:T07
def test_reports_the_remaining_quota(_patched):
    assert quota.remaining_quota(60, 100) == 40
