import sqlite3
from contextlib import closing
from pathlib import Path

from prism_sidecar.quality import classify
from prism_sidecar.quality_pilot import evaluate


def test_release_without_evidence_or_with_opinion_only():
    assert classify("Release", "Release").excerpt is None
    assert classify("How to", "I think this benchmark is perfect. " * 6).excerpt is None
    assert classify("案例", "立即订阅本周最精彩的案例。" * 15).excerpt is None


def test_mixed_release_requires_verbatim_body_evidence():
    passage = "The root cause was a missing transaction when the second worker wrote to the same database."
    body = "Release notes. " * 8 + passage
    result = classify("Version 2", body)
    assert result.labels == ["lesson", "release"]
    assert result.excerpt == passage


def test_sample_is_stratified_read_only_and_aggregate(tmp_path: Path):
    path = tmp_path / "sample.db"
    with closing(sqlite3.connect(path)) as db:
        db.execute("CREATE TABLE items(id,source_id,title_en,content,summary_zh,distilled_at)")
        db.executemany("INSERT INTO items VALUES(?,?,?,?,?,?)", [
            (i, i // 4, "private title", None, "private summary", 1) for i in range(8)
        ])
        db.commit()
    original = path.read_bytes()
    result = evaluate(path, 2)
    assert result["sources"] == result["thin_with_summary"] == 2
    assert result["review_candidates"] == 0 and "private" not in str(result)
    assert original == path.read_bytes()


def test_short_material_and_no_evidence_are_different():
    short = classify("Bug fix", "A null check prevents a crash.")
    assert short.thin and not short.skipped and short.excerpt is None
    assert classify("A", "   ").reason == "empty"
    assert classify("Release  1", "release 1\n").reason == "headline"
    assert classify("Newsletter", "Subscribe now!").reason == "promotion"
    assert not classify("Mixed", "Subscribe now! Read the update.").skipped


def test_video_placeholder_does_not_count_as_source_text():
    header = "# title\n- 发布: 2026-12-01\n- 字幕: none (unknown)\n" + "metadata " * 20
    marker = "\n## 字幕\n\n（无可用字幕,本条仅基于标题 + 简介生成）\n"
    assert classify("title", header + marker).reason == "empty"
    result = classify("title", header + "\n## 视频简介\n\n短视频内容" + marker)
    assert result.thin and not result.skipped and "release" not in result.labels


def test_open_question_is_not_presented_as_a_lesson():
    question = "What was the root cause of the intermittent outage on the primary server? "
    assert classify("An open question", question * 3).excerpt is None


def test_paired_review_masks_origin_skips_missing_and_counts_errors():
    from prism_sidecar.quality_pilot import Sample
    from prism_sidecar.quality_review import review

    rows = [
        Sample("a","not available","","Old output"),
        Sample("a","Unclear","short","Old output"),
        Sample("b","Only title","Only title","Overclaim"),
        Sample("b","Report","Release notes. "*12+"The root cause was a missing transaction in the second worker.","Needs context"),
    ]
    def choose(prompt: str, options: str) -> str:
        assert "excerpt" not in prompt and "summary" not in prompt
        if options=="ynu":
            return "u" if "Unclear" in prompt else "n" if "Only title" in prompt else "y"
        return "x" if "Overclaim" in prompt else "c" if "Needs context" in prompt else "r"
    result=review(rows, choose)
    assert result["sample"]==dict(samples=4,unavailable=1,uncertain=1,positive=1,negative=1)
    assert result["arms"]["summary"]["false_positives"]==1
    assert result["arms"]["summary"]["unsupported"]==result["arms"]["summary"]["missing_conditions"]==1
    assert result["arms"]["excerpt"]["reusable"]==result["arms"]["excerpt"]["abstained"]==1
    assert "Overclaim" not in str(result)


def test_terminal_display_strips_control_sequences():
    from prism_sidecar.quality_review import display

    assert display("私有\n\x1b[2J\x07\u202e") == "私有\n [2J  "


def test_blind_sample_refills_from_items_with_both_materials(tmp_path: Path):
    path = tmp_path / "pairs.db"
    body = "The root cause was a worker retrying before the transaction was committed. " * 3
    with closing(sqlite3.connect(path)) as db:
        db.execute("CREATE TABLE items(id,source_id,title_en,content,summary_zh,distilled_at)")
        db.executemany("INSERT INTO items VALUES(?,1,'test',?,?,1)", [
            (1, None, "old"), (2, body, ""), (3, body, "old"), (4, body, "old"),
        ])
        db.commit()
    stats = evaluate(path, 2, paired=True)
    assert stats["samples"] == stats["reviewable_bodies"] == stats["summaries"] == 2
    assert stats["review_candidates"] == stats["exact_quotes"] == 2
