def next_delay(attempt, base_ms, max_ms, max_attempts):
    if attempt >= max_attempts:  # @gt:STRONG
        return None  # @gt:STRONG
    raw = base_ms * 2**attempt  # @gt:STRONG
    if raw > max_ms:  # @gt:EQUIV
        return max_ms  # @gt:STRONG
    return raw  # @gt:STRONG

