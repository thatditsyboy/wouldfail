"""clamp-equiv (Python part of TC-MUT-089)."""


def cap(raw, max_ms):
    if raw > max_ms:
        return max_ms
    return raw


def cap_expr(x, m):
    return m if x > m else x


def not_clamp_offset(x, m):
    if x > m:
        return m - 1
    return x


def not_clamp_raise(x, m):
    if x > m:
        raise ValueError("over")
    return x


def not_clamp_other_bound(x, m, limit):
    if x > m:
        return limit
    return x
