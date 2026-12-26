from pkg.backoff import next_delay

OPTS = dict(base_ms=100, max_ms=1000, max_attempts=5)


def test_starts_at_the_base_delay():
    assert next_delay(0, **OPTS) == 100


def test_doubles_on_each_attempt():
    assert next_delay(1, **OPTS) == 200
    assert next_delay(2, **OPTS) == 400


def test_caps_at_max_ms():
    assert next_delay(4, **OPTS) == 1000


def test_allows_the_last_attempt():
    assert next_delay(4, base_ms=100, max_ms=100000, max_attempts=5) == 1600


def test_gives_up_once_attempts_are_exhausted():
    assert next_delay(5, **OPTS) is None
    assert next_delay(6, **OPTS) is None
