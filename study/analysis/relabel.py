#!/usr/bin/env python3
"""Draw the blind re-label sample for the intra-rater check (OD-1, protocol §6). Stdlib only.

  relabel.py --audit DIR --seed <studySeed> --at <ISO time of the re-label session> [--out FILE]

Target = ceil(15% of the labelled survivor-scheme items: survivors and clamp items). Eligible = those
labelled at least 5 days before --at. Because the labelling queue is in random order, the eligible
items are a random subset of the labelled ones, so drawing among them keeps the sample random.
Draw order: H(studySeed, "relabel:<item_id>"), the protocol's hash. Writes DIR/relabel.csv (or --out)
with the item columns only: the first label is never shown. Refuses to overwrite an existing sheet.
"""
import argparse
import csv
import math
import sys
from datetime import datetime, timedelta
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "harvest"))
from studylib import h  # noqa: E402

SHARE = 0.15
MIN_DAYS = 5
COLUMNS = ["item_id", "item_type", "language", "operator", "label", "type_invalid", "confidence", "rationale",
           "minutes", "relabelled_at", "notes"]
LABELS = ("real-gap", "equivalent", "noise", "tool-error", "unsure")


def read(path):
    p = Path(path)
    if not p.exists():
        return []
    with p.open(newline="") as f:
        return list(csv.DictReader(f))


def draw(items, labels, seed, at):
    cutoff = datetime.strptime(at[:16], "%Y-%m-%dT%H:%M") - timedelta(days=MIN_DAYS)
    scheme = {r["item_id"]: r for r in items if r["item_type"] == "survivor"}
    labelled = [r for r in labels if r["item_id"] in scheme and r.get("label") in LABELS]
    target = math.ceil(SHARE * len(labelled))
    eligible = [r["item_id"] for r in labelled
                if r.get("labelled_at") and datetime.strptime(r["labelled_at"][:16], "%Y-%m-%dT%H:%M") <= cutoff]
    picked = sorted(eligible, key=lambda i: (h(seed, f"relabel:{i}"), i))[:target]
    return [scheme[i] for i in picked], {"labelled": len(labelled), "target": target, "eligible": len(eligible),
                                         "picked": len(picked)}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--audit", required=True, help="the audit dir with items.csv and labels.csv")
    ap.add_argument("--seed", type=int, required=True)
    ap.add_argument("--at", required=True, help="ISO time of the re-label session, e.g. 2027-01-10T09:00")
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    out = Path(a.out or Path(a.audit) / "relabel.csv")
    if out.exists():
        raise SystemExit(f"relabel: {out} exists; the sample is drawn once")
    rows, stats = draw(read(Path(a.audit) / "items.csv"), read(Path(a.audit) / "labels.csv"), a.seed, a.at)
    with out.open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=COLUMNS)
        w.writeheader()
        for r in rows:
            w.writerow({k: r.get(k, "") for k in ("item_id", "item_type", "language", "operator")})
    print(stats)
    if stats["picked"] < stats["target"]:
        print(f"relabel: only {stats['picked']} of {stats['target']} eligible; report the shortfall", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
