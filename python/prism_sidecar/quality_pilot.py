"""Read-only RC4 baseline. Do not import the pipeline, resolve credentials or store excerpts."""

from __future__ import annotations

import argparse
import json
import sqlite3
from collections import Counter
from contextlib import closing
from pathlib import Path
from typing import NamedTuple

from prism_sidecar.quality import classify, source_text


class Sample(NamedTuple):
    source: str
    title: str
    body: str
    summary: str


def samples(path: Path, limit: int = 40, *, paired: bool = False) -> list[Sample]:
    # Round-robin across source and length buckets, stable for a fixed database snapshot.
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
        conn.execute("PRAGMA query_only=ON")
        conn.create_function("has_body", 1, lambda body: bool(source_text(body or "").strip()))
        rows = conn.execute(
            """WITH ranked AS (
                SELECT id, source_id, CASE WHEN length(trim(coalesce(content,''))) < 120 THEN 0
                    WHEN length(content) < 900 THEN 1 ELSE 2 END AS bucket
                FROM items WHERE distilled_at IS NOT NULL
                    AND (NOT ? OR (has_body(content) AND length(trim(coalesce(summary_zh,'')))>0))
            ), sample AS (
                SELECT id, row_number() OVER (PARTITION BY source_id,bucket ORDER BY id) AS position
                FROM ranked
            )
            SELECT source_id,coalesce(title_en,''),coalesce(content,''),coalesce(summary_zh,'')
            FROM sample JOIN items USING(id) ORDER BY position,id LIMIT ?""",
            (paired, limit),
        ).fetchall()
    return [Sample(*row) for row in rows]


def evaluate(path: Path, limit: int = 40, *, paired: bool = False) -> dict:
    rows = samples(path, limit, paired=paired)
    labels: Counter[str] = Counter()
    reasons: Counter[str] = Counter()
    counts = dict(
        samples=len(rows),
        sources=len({row[0] for row in rows}),
        summaries=0,
        thin=0,
        thin_with_summary=0,
        skipped=0,
        review_candidates=0,
        exact_quotes=0,
        reviewable_bodies=0,
    )
    for _, title, body, summary in rows:
        summarized = bool(summary.strip())
        result = classify(title, body)
        labels.update(result.labels)
        if result.reason:
            reasons[result.reason] += 1
        counts["exact_quotes"] += bool(result.excerpt and result.excerpt in body)
        counts["reviewable_bodies"] += result.reason != "empty"
        counts["summaries"] += summarized
        counts["skipped"] += result.skipped
        counts["thin"] += result.thin
        counts["thin_with_summary"] += result.thin and summarized
        counts["review_candidates"] += result.excerpt is not None
    return {**counts, "labels": dict(sorted(labels.items())), "skip_reasons": dict(sorted(reasons.items()))}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, required=True)
    parser.add_argument("--limit", type=int, choices=range(30, 51), default=40)
    parser.add_argument("--paired", action="store_true", help="Only include rows with source text and a summary")
    args = parser.parse_args()
    print(json.dumps(evaluate(args.db, args.limit, paired=args.paired), indent=2))
