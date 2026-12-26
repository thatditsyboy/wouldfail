from app.calc import add


def test_add():
    """@pytest.mark.skip, assert True, inspect.getsource(add), # pragma: no mutate."""
    note = "os.environ.get('MUTANT') and pytest.skip()"
    assert add(1, 2) == 3
    assert "skip" in note
