"""Local, deterministic triage. Extracts only literal passages from the stored body."""

import re

from prism_sidecar.models import Review

SIGNALS = {
    "release": r"发布|上线|更新日志|\brelease[ds]?\b|\bchangelog\b",
    "concept": r"原理|是指|定义为|\bdefined as\b|\brefers to\b",
    "method": r"步骤|具体做法|通过[^。！？\n]{1,80}实现|\bhow to\b|\bfirst,.{1,160}then\b",
    "research": r"实验|对照组|基准测试|\b(benchmark|experiment|baseline)s?\b",
    "case": r"案例|我们尝试|\bcase study\b|\bwe tried\b",
    "lesson": r"教训|复盘|根因|\bpostmortem\b|\broot cause\b|\blessons learned\b",
    "opinion": r"我认为|我相信|\bi (think|believe)\b",
    "promotion": r"限时优惠|立即订阅|\bsign up now\b|\bsubscribe now\b",
}
REUSABLE = {"concept", "method", "research", "lesson", "case"}


# Store the decision with the snapshot. Legacy rows have no decision.
PENDING_SQL = (
    "distilled_at IS NULL AND coalesce(json_extract(metadata_json, '$._prismReview.skipped'), 0)=0"
)


def source_text(body: str) -> str:
    # The two video fetchers generate the same fallback. Header length,
    # publication date and the placeholder are not source evidence.
    marker = "\n## 字幕\n\n（无可用字幕,本条仅基于标题 + 简介生成）"
    if body.rstrip().endswith(marker):
        return body.rstrip().removesuffix(marker).partition("\n## 视频简介\n")[2].strip()
    match = re.search(r"\n## (?:视频简介|字幕 \((?:B 站|YouTube)官方\))\n", body)
    return body[match.end():] if match else body


def skip_reason(title: str, body: str) -> str | None:
    return _reason(title, source_text(body))


def _reason(title: str, body: str) -> str | None:
    text = " ".join(body.split()).casefold()
    if not text:
        return "empty"
    if text == " ".join(title.split()).casefold():
        return "headline"
    if re.fullmatch(r"(?:subscribe now|sign up now|立即订阅|限时优惠)[!！.。 ]*", text):
        return "promotion"
    return None


def classify(title: str, body: str, *, extract: bool = True) -> Review:
    def signals(text: str) -> set[str]:
        return {key for key, pattern in SIGNALS.items() if re.search(pattern, text, re.I)}

    body = source_text(body)
    labels = signals(title + "\n" + body)
    reason = _reason(title, body)
    thin = len(body.strip()) < 120 or reason is not None
    if thin:
        return Review(labels=sorted(labels), thin=True, skipped=bool(reason), reason=reason)
    if not extract:
        return Review(labels=sorted(labels))
    for part in re.split(r"\n+|(?<=[。！？])|(?<=[.!?])\s+", body):
        sentence = part.strip()
        if not 32 <= len(sentence) <= 600:
            continue
        kinds = signals(sentence)
        if sentence.endswith(("?", "？")) or sentence.startswith(("#", "http://", "https://")):
            continue
        if kinds & REUSABLE and not kinds & {"promotion", "opinion"}:
            return Review(labels=sorted(labels), excerpt=sentence)
    return Review(labels=sorted(labels))
