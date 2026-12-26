from app.pricing import apply_limit


def test_fixture():
    assert "X" in open("tests/fixtures/sample.py").read()
    assert apply_limit(1, 2) == 1
