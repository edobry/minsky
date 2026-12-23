"""Synthetic fixture for mt#5471. The bug is deliberate."""


def clamp(value, low, high):
    """Return VALUE limited to the closed interval [LOW, HIGH]."""
    return max(low, min(value, low))
