def mean(xs):
    if len(xs) == 0:  # @gt:UNCOVERED:no-test-file
        return 0  # @gt:UNCOVERED:no-test-file
    total = 0  # @gt:UNCOVERED:no-test-file
    for x in xs:
        total += x  # @gt:UNCOVERED:no-test-file
    return total / len(xs)  # pragma: no cover  # @gt:UNCOVERED:no-test-file @gt:T09
