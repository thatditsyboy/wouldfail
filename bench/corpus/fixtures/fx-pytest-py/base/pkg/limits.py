def apply_limit(value, limit, overflow=None):
    if value > limit:
        return limit
    return value
