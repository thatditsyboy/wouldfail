from app.pricing import compute_price


def test_price(mocker):
    mocker.patch("app.pricing.compute_price", return_value=10)
    assert compute_price(1) == 10
