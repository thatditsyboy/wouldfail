from pkg.eligibility import can_ship


def test_ships_a_parcel_at_the_weight_limit():
    assert can_ship(30, "US") is True


def test_refuses_an_overweight_parcel_to_a_blocked_country():
    assert can_ship(31, "XX") is False
