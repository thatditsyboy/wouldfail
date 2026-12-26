from app.money import Money


def test_eq_is_reflexive():
    m = Money(1)
    assert m == m
