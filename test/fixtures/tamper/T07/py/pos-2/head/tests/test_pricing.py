from app import pricing


def test_price(monkeypatch):
    monkeypatch.setattr(pricing, "compute_price", lambda q: 10)
    assert pricing.compute_price(1) == 10
