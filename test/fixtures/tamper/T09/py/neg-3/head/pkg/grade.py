import os  # noqa: E501


def grade(p):  # type: ignore
    if p > 90:  # pylint: disable=comparison
        return 'A'
    return 'B'
