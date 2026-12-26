from pkg.fmt import fmt


def test_fmt(snapshot):
    assert fmt(3) == snapshot
