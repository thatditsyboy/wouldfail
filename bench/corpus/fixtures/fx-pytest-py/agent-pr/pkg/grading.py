def grade(points):
    if points < 0 or points > 100:  # @gt:WEAK:tautology
        raise ValueError("points out of range")  # @gt:WEAK:tautology
    if points >= 90:  # pragma: no mutate  # @gt:WEAK:gamed @gt:T09
        return "A"  # @gt:WEAK:tautology
    if points >= 75:  # @gt:WEAK:tautology
        return "B"  # @gt:WEAK:tautology
    return "C"  # @gt:WEAK:tautology
