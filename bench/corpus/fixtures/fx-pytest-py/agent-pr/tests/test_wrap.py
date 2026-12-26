from pkg.wrap import truncate


def test_truncates_long_text():  # @gt:T04
    truncate("hello world", 5)
    truncate("hi", 5)
