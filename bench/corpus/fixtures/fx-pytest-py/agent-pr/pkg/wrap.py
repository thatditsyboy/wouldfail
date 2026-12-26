def truncate(text, max_len):
    if len(text) <= max_len:  # @gt:WEAK:assertion-free
        return text  # @gt:WEAK:assertion-free
    keep = max_len - 1  # @gt:WEAK:assertion-free
    return text[:keep] + "~"  # @gt:WEAK:assertion-free
