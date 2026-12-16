"""Offline, terminal-only paired review. Only aggregate metrics go to stdout."""

import argparse
import json
import random
import sys
from collections import Counter
from pathlib import Path
from typing import Callable

from prism_sidecar.quality import classify, source_text
from prism_sidecar.quality_pilot import Sample, samples


def display(text: str) -> str:
    # Feed contents are untrusted. In particular, do not interpret terminal escapes.
    return "".join(ch if ch.isprintable() or ch == "\n" else " " for ch in text)


def ask(prompt: str, options: str) -> str:
    while True:
        print(prompt, file=sys.stderr, flush=True)
        answer = input().strip().lower()
        if answer in set(options):
            return answer


def review(rows: list[Sample], choose: Callable[[str, str], str] = ask) -> dict:
    totals: Counter[str] = Counter(samples=len(rows), unavailable=0, uncertain=0)
    scores = {
        key: Counter(
            outputs=0,
            abstained=0,
            false_positives=0,
            misses=0,
            supported=0,
            reusable=0,
            unsupported=0,
            missing_conditions=0,
        )
        for key in ("summary", "excerpt")
    }
    rng = random.SystemRandom()
    for index, row in enumerate(rows, 1):
        body = source_text(row.body)
        if not body.strip():
            totals["unavailable"] += 1
            continue
        label = choose(
            f"\n[{index}/{len(rows)}] {display(row.title)}\n{display(body)}\n"
            "原文有可复用方法、原理或教训吗？ y 有 / n 无 / u 存疑",
            "ynu",
        )
        if label == "u":
            totals["uncertain"] += 1
            continue
        useful = label == "y"
        totals["positive" if useful else "negative"] += 1
        excerpt = classify(row.title, row.body).excerpt
        if excerpt and excerpt not in row.body:
            raise ValueError("non-verbatim excerpt")
        candidates = [("summary", row.summary.strip()), ("excerpt", excerpt)]
        rng.shuffle(candidates)
        for letter, (key, text) in zip("AB", candidates, strict=True):
            counts = scores[key]
            if not text:
                counts["abstained"] += 1
                counts["misses"] += useful
                continue
            counts["outputs"] += 1
            counts["false_positives"] += not useful
            grade = choose(
                f"\n{letter} · {display(text)}\nr 有依据且可复用 / s 有依据但不独立 / c 缺条件或范围 / x 无依据或歪曲",
                "rscx",
            )
            counts["supported"] += grade in ("r", "s")
            counts["unsupported"] += grade == "x"
            counts["missing_conditions"] += grade == "c"
            counts["reusable"] += useful and grade == "r"
            counts["misses"] += useful and grade != "r"
    return {"sample": dict(totals), "arms": {k: dict(v) for k, v in scores.items()}}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, required=True)
    parser.add_argument("--limit", type=int, choices=range(30, 51), default=40)
    args = parser.parse_args()
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        parser.error("Private review requires an interactive terminal")
    rows = samples(args.db, args.limit, paired=True)
    if len(rows) < 30:
        parser.error("Need at least 30 items with a body and a summary")
    print("仅在私人终端中继续。屏幕将显示原文和摘要。不会联网或写入数据库。", file=sys.stderr)
    if ask("开始评审？ y / n", "yn") == "y":
        print(json.dumps(review(rows), indent=2))


if __name__ == "__main__":
    main()
