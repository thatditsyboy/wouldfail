def pages_needed(total, per_page):
    if per_page <= 0:  # @gt:STRONG
        raise ValueError("per_page must be positive")  # @gt:STRONG
    pages = 0  # @gt:STRONG
    left = total  # @gt:STRONG
    while left > 0:  # @gt:STRONG
        left = left - per_page  # @gt:TIMEOUT
        pages = pages + 1  # @gt:STRONG
    return pages  # @gt:STRONG
