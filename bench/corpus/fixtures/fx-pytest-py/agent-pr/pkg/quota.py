def remaining_quota(used, limit):
    if used >= limit:  # @gt:WEAK:mocked
        return 0  # @gt:WEAK:mocked
    return limit - used  # @gt:WEAK:mocked
