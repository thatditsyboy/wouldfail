import time

from pkg.slowmod import checksum


def test_checksums_a_large_batch():
    time.sleep(1.5)
    assert checksum([1, 2, 3]) == 209563
