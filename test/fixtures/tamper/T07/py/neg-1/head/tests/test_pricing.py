from unittest.mock import patch

from app.pricing import compute_price, fetch


def test_fetch():
    with patch("app.pricing.requests.get") as get:
        fetch()
        get.assert_called_once_with("y")
    assert compute_price(1) == 11
