from pkg.fmt import fmt


def test_fmt(snapshot):
    snapshot.assert_match(fmt(3), 'fmt.txt')
