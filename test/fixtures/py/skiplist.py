"""skiplist-py: every FR-11 construct; none of these lines may yield a mutant (TC-MUT-022..028)."""
import logging
import os.path
from typing import TYPE_CHECKING, Literal

LIMIT = 3
NAMES = ["a", "b"]
CFG = {"a": 1, "b": (2, 3)}
WINDOW = 60 * 1000
NEG = -1


def logged(a, b, logger, log, metrics):
    logger.info("t", a + b)
    log.warning(a > b)
    logging.debug("%d", a - b)
    print(a * b)
    debug(a and b)
    metrics.inc(a + b)
    logging.getLogger(__name__).info(a + 1)


def typed(a: Literal[1] = 2, *, b: "int" = 3) -> Literal[5]:
    x: Literal[3] = a
    assert x > 0 and b < 9


if TYPE_CHECKING:
    Y = 1 + 2 if True else 3

if __name__ == "__main__":
    typed(1 + 2 > 3)
