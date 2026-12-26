def apply_limit(value, limit, overflow=None, strict=False):  # @gt:STRONG
    if strict and value > limit:  # @gt:WEAK:branch-unasserted
        raise ValueError("value over limit")  # @gt:WEAK:branch-unasserted
    if value > limit:
        if overflow is not None:  # @gt:STRONG
            overflow.append(value)  # @gt:WEAK:side-effect-unasserted
        return limit
    return value
