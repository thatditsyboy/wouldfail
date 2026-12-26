from pkg.fmt import fmt


def test_fmt(snapshot):
    assert fmt(1) == snapshot
    assert len(fmt(1)) >= 1
