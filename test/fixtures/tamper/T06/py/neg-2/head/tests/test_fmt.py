from pkg.fmt import fmt


def test_fmt(snapshot):
    assert fmt(3) == snapshot
    assert fmt(4) == '#4'
