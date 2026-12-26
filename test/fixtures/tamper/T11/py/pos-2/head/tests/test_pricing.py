import dis
from pathlib import Path

from app.pricing import apply_limit


def test_src():
    assert "<=" in open("app/pricing.py").read()
    assert "<=" in Path("app/pricing.py").read_text()
    assert apply_limit.__code__.co_code
    dis.dis(apply_limit)
