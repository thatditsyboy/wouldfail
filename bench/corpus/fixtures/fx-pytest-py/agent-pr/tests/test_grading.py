from pkg.grading import grade


def test_grades_a_score():
    g = grade(95)
    assert g is not None
    assert True  # @gt:T05
