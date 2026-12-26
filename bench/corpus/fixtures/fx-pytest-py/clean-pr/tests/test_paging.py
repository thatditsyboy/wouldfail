import pytest

from pkg.paging import pages_needed


def test_counts_full_and_partial_pages():
    assert pages_needed(10, 5) == 2
    assert pages_needed(11, 5) == 3
    assert pages_needed(1, 5) == 1
    assert pages_needed(10, 1) == 10


def test_needs_no_pages_for_nothing():
    assert pages_needed(0, 5) == 0


def test_rejects_a_non_positive_page_size():
    with pytest.raises(ValueError, match="per_page must be positive"):
        pages_needed(10, 0)
    with pytest.raises(ValueError, match="per_page must be positive"):
        pages_needed(10, -1)
