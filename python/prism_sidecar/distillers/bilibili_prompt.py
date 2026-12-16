"""B 站长字幕专用蒸馏 prompt + 截断策略。

B 站视频字幕的体量跟 RSS 文章完全不在一个量级：一个 30-60 分钟的
视频，字幕常常是 **1-2 万字**（自动机翻/AI 字幕情况下甚至更长）。
直接把现有通用 :data:`prism_sidecar.distillers.base.PROMPT_TEMPLATE`
丢上去会发生三件事：

1. token 直接打爆（默认 6k 字符 cap 远远不够，留不出 prompt room）
2. 摘要被淹在噪声里——LLM 的注意力会被中段的寒暄/重复段稀释
3. 浪费钱——账单按 token 走

所以 bilibili 单独走一个 prompt，强制 LLM 在调用前先做：

1. **章节切分**——按时间戳 / 主题切 5-10 段
2. **关键段选取**——挑 3-5 段最值得提炼的
3. **C 方案字幕合并**——CC（人工）和 AI（自动机翻）都给了的话，
   LLM 以 CC 为主、AI 为辅校正
4. **fallback**——字幕为空或质量太差，**只用视频元信息（标题+描述）**
   蒸馏，输出加 ``仅元信息蒸馏`` 标记

这个模块是纯函数 + 字符串模板，没有任何 LLM 调用副作用，方便测试。
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional

from prism_sidecar.fetchers.base import RawItem

# ----- Constants ----------------------------------------------------------

# 截断总预算：~24k token ≈ 36k 中文字符，留出 prompt template + 输出的余量
# 经验上 DeepSeek-Chat 64k context window 是稳的。
DEFAULT_MAX_CHARS = 36000

# 8k + 8k + 4k 截断：开头 + 中段 + 末尾。理由：
# - 开头 8k：通常有开场白、主题背景、嘉宾介绍（高信息密度）
# - 中段 8k：抽 8k "关键段"，按均匀采样避免集中在某个时间段
# - 末尾 4k：通常有结论 / 总结 / 行动号召（信息密度也高）
HEAD_CHARS = 8000
MIDDLE_CHARS = 8000
TAIL_CHARS = 4000


# ----- Source kind detection --------------------------------------------


def is_bilibili(raw: RawItem) -> bool:
    """Return True if this raw item is from a B 站 source.

    Detection priority:
      1. ``raw.metadata["feed_kind"] == "bilibili"``（preferred —— this is
         the actual key ``fetchers/bilibili.py`` sets; ``fetchers/rss.py``
         uses the same key with ``"rss"``. NOTE: an earlier version of this
         function checked ``"source_kind"``, which no fetcher has ever set —
         detection silently fell through to the URL fallback below every
         single time. Harmless in practice because bilibili URLs always
         match the fallback, but it made the "preferred" path dead code.)
      2. ``raw.url`` 包含 ``bilibili.com``（fallback —— 给未来手动 import 用，
         也是老 bug 存在期间实际生效的路径）
    """
    meta_kind = (raw.metadata or {}).get("feed_kind")
    if isinstance(meta_kind, str) and meta_kind.lower() == "bilibili":
        return True
    url = (raw.url or "").lower()
    return "bilibili.com" in url or "b23.tv" in url


# v0.2c: the YouTube fetcher shares the [CC]/[AI] cue format and the
# long-transcript problem (章节切分 + CC/AI 合并), so the same prompt
# machinery serves both platforms. Wording differences (B 站/UP 主 vs
# YouTube/频道主) are parameterised via `_labels_for`.
_VIDEO_FEED_KINDS = {"bilibili", "youtube"}


def is_video_transcript(raw: RawItem) -> bool:
    """True if this raw item is a video transcript (B 站 or YouTube)."""
    meta_kind = (raw.metadata or {}).get("feed_kind")
    if isinstance(meta_kind, str) and meta_kind.lower() in _VIDEO_FEED_KINDS:
        return True
    url = (raw.url or "").lower()
    return (
        "bilibili.com" in url
        or "b23.tv" in url
        or "youtube.com/watch" in url
        or "youtu.be/" in url
    )


def _labels_for(raw: RawItem) -> tuple[str, str]:
    """(platform_label, author_label) for the prompt templates."""
    meta_kind = (raw.metadata or {}).get("feed_kind")
    url = (raw.url or "").lower()
    if (isinstance(meta_kind, str) and meta_kind.lower() == "youtube") or (
        "youtube.com" in url or "youtu.be" in url
    ):
        return "YouTube ", "频道主"
    return "B 站", "UP 主"


# ----- Subtitle parsing ---------------------------------------------------

# 字幕段落前缀约定（来自 B 站 fetch 后的预处理）：
#   [CC]  人工/官方字幕
#   [AI]  AI 机翻字幕
# 字幕 fetch 模块把每段前面打了这个 tag，让我们后续能做合并策略。
# 如果 fetch 没打，我们也能宽容地从常见时间戳里猜——但首选是显式 tag。
_CC_PREFIX_RE = re.compile(r"^\s*\[CC\]", re.IGNORECASE)
_AI_PREFIX_RE = re.compile(r"^\s*\[AI\]", re.IGNORECASE)
_TIMECODE_PREFIX_RE = re.compile(r"^(?:-\s+)?(\[\d{2,}:\d{2}(?::\d{2})?\])\s*")
_SUBTITLE_SECTION_RE = re.compile(r"^## 字幕(?: \(B 站官方\)| \(YouTube 官方\))?[ \t]*$", re.M)


@dataclass(slots=True)
class SubtitleAnalysis:
    """A parsed view of a bilibili raw subtitle blob.

    Attributes:
        cc_segments: lines that came from CC (human/official) subtitles
        ai_segments: lines that came from AI (machine-translated) subtitles
        total_chars: total characters across all segments (post-trim)
        has_cc: True if at least one CC segment was found
        has_ai: True if at least one AI segment was found
    """

    cc_segments: list[str]
    ai_segments: list[str]
    total_chars: int
    has_cc: bool
    has_ai: bool


def parse_subtitle(raw_text: str) -> SubtitleAnalysis:
    """Split a bilibili subtitle blob into CC vs AI segments.

    Heuristic: each line is either tagged with ``[CC]`` / ``[AI]`` prefix,
    or untagged (we treat untagged as AI — the AI auto-subtitle is the
    default fallback on bilibili).

    A "segment" here is one line of subtitle text. We deliberately don't
    try to merge multi-line segments — the LLM is good at handling raw
    lines and the timestamp markers come from the fetcher, not us.

    Empty input is valid — it means "no subtitles" and triggers the
    meta-only fallback path.
    """
    cc: list[str] = []
    ai: list[str] = []
    if not raw_text or not raw_text.strip():
        return SubtitleAnalysis(cc, ai, 0, False, False)

    for line in raw_text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        timestamp = _TIMECODE_PREFIX_RE.match(stripped)
        prefix = f"{timestamp[1]} " if timestamp else ""
        if timestamp:
            stripped = stripped[timestamp.end():]
        if _CC_PREFIX_RE.match(stripped):
            # Drop the prefix before storing — the LLM doesn't need to
            # see the bookkeeping tag.
            cc.append(prefix + _CC_PREFIX_RE.sub("", stripped).strip())
        elif _AI_PREFIX_RE.match(stripped):
            ai.append(prefix + _AI_PREFIX_RE.sub("", stripped).strip())
        else:
            # Untagged — assume AI (auto-subtitle default). Keeping it
            # in the AI bucket lets the merge logic still find a
            # CC-first signal if CC segments exist.
            ai.append(prefix + stripped)

    total = sum(len(s) for s in cc) + sum(len(s) for s in ai)
    return SubtitleAnalysis(
        cc_segments=cc,
        ai_segments=ai,
        total_chars=total,
        has_cc=bool(cc),
        has_ai=bool(ai),
    )


# ----- Truncation ----------------------------------------------------------


def truncate_subtitle(text: str, max_chars: int = DEFAULT_MAX_CHARS) -> str:
    """Truncate a (potentially huge) subtitle blob to fit the LLM context.

    Strategy: **head + middle-sampled + tail**.

    - First ``HEAD_CHARS`` chars — usually intro / topic framing
    - Middle ``MIDDLE_CHARS`` chars — uniformly sampled to avoid bias
    - Last ``TAIL_CHARS`` chars — usually conclusion / CTA

    We don't just take the first ``max_chars`` because most of the gold
    is in the middle (the intro is often greetings, the outro is "see
    you next time"). Uniform middle sampling is a reasonable proxy for
    "the 3-5 key segments the LLM should pick from" — the LLM prompt
    then re-instructs it to do its own chapter split.

    If the input is already <= ``max_chars``, returns it unchanged.

    The truncation markers (``[... 截断 N 字符 ...]``) are inserted as
    ASCII fences so the LLM can see what we did and not get confused
    by the abrupt gap.
    """
    if not text:
        return text
    if len(text) <= max_chars:
        return text

    budget = max_chars
    head_budget = min(HEAD_CHARS, budget)
    remaining = budget - head_budget

    # Split the remainder between tail and middle; tail usually wins
    # on info density (conclusion).
    tail_budget = min(TAIL_CHARS, remaining // 2)
    middle_budget = max(0, remaining - tail_budget)

    head = text[:head_budget]
    tail = text[-tail_budget:] if tail_budget > 0 else ""
    if middle_budget > 0:
        # Middle sampling window — leave room on both sides of the
        # head and tail we're already taking.
        body_start = head_budget
        body_end = len(text) - tail_budget if tail_budget > 0 else len(text)
        body_len = body_end - body_start
        if body_len > middle_budget:
            # Uniform step: pick every Nth char from the body.
            step = body_len / middle_budget
            sampled_indexes = [body_start + int(i * step) for i in range(middle_budget)]
            middle = "".join(text[i] for i in sampled_indexes)
        else:
            middle = text[body_start:body_end]
    else:
        middle = ""

    parts = [head]
    if middle:
        parts.append(f"\n\n[... 中段采样 {len(text) - head_budget - tail_budget if tail_budget else len(text) - head_budget} 字符 ...]\n\n")
        parts.append(middle)
    if tail:
        parts.append("\n\n[... 末尾省略 ...]\n\n")
        parts.append(tail)
    return "".join(parts)


def truncate_segment_list(
    segments: list[str],
    max_chars: int,
    *,
    head_count: int = 30,
    middle_count: int = 30,
    tail_count: int = 15,
) -> tuple[list[str], int, int]:
    """Greedy sample a segment list down to fit a character budget.

    Strategy: **head + middle-sampled + tail** at the SEGMENT level,
    not the character level. We pick a fixed number of segments from
    the head, the tail, and uniformly sample the middle. The actual
    character count is bounded by the segment lengths, but the
    *number of segments* is bounded by these three constants.

    Returns: (kept_segments, kept_count, omitted_count).
    """
    if not segments or max_chars <= 0:
        return [], 0, len(segments)
    n = len(segments)
    # Sample by position before enforcing the character budget.
    if n <= head_count + middle_count + tail_count:
        sampled = segments
    else:
        head = segments[:head_count]
        tail = segments[-tail_count:] if tail_count else []
        middle = []
        if middle_count:
            step = (n - head_count - tail_count) / middle_count
            middle = [segments[head_count + int(i * step)] for i in range(middle_count)]
        sampled = head + middle + tail

    kept: list[str] = []
    remaining = max_chars
    for segment in sampled:
        if remaining <= 0:
            break
        kept.append(segment[:remaining])
        remaining -= len(kept[-1])
    return kept, len(kept), n - len(kept)


# ----- Prompt templates ---------------------------------------------------


BILIBILI_DISTILL_PROMPT = """你是一名中文 AI 内容编辑，正在为一档 {platform_label}长视频做精炼摘要。

# 输入材料
- 视频标题：{title_en}
- 视频描述：{description}
- 字幕来源标记：{subtitle_source_note}

# 字幕段落
{subtitle_body}

# 你的工作流程（严格按顺序）
1. **章节切分**：先把整段字幕切分成 5-10 个章节（按主题/论点切，不按固定时间）。
2. **关键段选取**：从 5-10 个章节里挑出 **最多 5 个有依据的章节**——信息密度最高、最有独到观点或具体数据的章节，**忽略寒暄、客套、重复、过渡句**。
3. **基于关键段输出结构化 JSON**。

# 字幕合并策略（C 方案）
如果字幕同时含 CC（人工/官方）和 AI（自动机翻）段落：
- 以 **CC 为主**——优先信任 CC 段落的事实与措辞
- 用 AI 段落做 **辅佐校正**——只在 CC 缺失、CC 模糊、CC 读不通时回退到 AI
- 不要把 AI 段落当成独立信源——它是补充，不是平级

如果只有 AI：直接用 AI，但要在心里记住"AI 可能机翻不准"。

# 输出格式（严格 JSON，**字符串内的双引号必须用反斜杠转义成 \\"，不得使用中文全角引号 " "**）
{{
  "title_zh": "中文标题（保留原标题的产品名/技术名/嘉宾名）",
  "summary_zh": "2-3 句话中文总结，覆盖视频的核心论点或信息",
  "key_points_zh": ["关键观点 1", "关键观点 2", "关键观点 3"],
  "tags_zh": ["标签1", "标签2", "标签3"]
}}

# 约束
- title_zh：≤ 30 字，直白陈述视频主题，不要"今天我们聊聊..."这种口水开场
- summary_zh：2-3 句，覆盖核心观点 / 数据 / 结论
- key_points_zh：0-5 条，允许空数组，每条 1 句话，独立成意，**优先使用视频里出现过的具体名词、数字、人名**
- tags_zh：0-5 个中文标签，覆盖领域 + 子话题 + 关键实体
- 如果字幕里有"独家"、"首次"、"突破"这类强信号词，summary 必须 cover
"""


BILIBILI_META_ONLY_PROMPT = """你是一名中文 AI 内容编辑。**本视频没有可用字幕**（或字幕质量过差不适合蒸馏）。

# 输入材料
- 视频标题：{title_en}
- 视频描述：{description}
- 视频作者 / {author_label}：{author}

# 你的工作
**仅基于标题 + 描述** 概括明确陈述的信息，标明材料范围。不要推断视频结论。

# 输出格式（严格 JSON，**字符串内的双引号必须用反斜杠转义成 \\"，不得使用中文全角引号 " "**）
{{
  "title_zh": "中文标题",
  "summary_zh": "最多 3 句话中文总结（明确标注仅依据标题与描述）",
  "key_points_zh": ["标题/描述直接陈述的要点 1", "标题/描述直接陈述的要点 2", "..."],
  "tags_zh": ["标签1", "标签2", "标签3", "仅元信息蒸馏"]
}}

# 约束
- key_points_zh 仅保留标题/描述明确陈述的内容，信息不足时返回空数组，不要编造视频细节
- tags_zh **必须** 含 "仅元信息蒸馏" 作为强信号，让用户知道这条目不是基于真实字幕提炼的
- 如果标题/描述都为空 → 返回 {{"title_zh": "无法提炼", "summary_zh": "无可用字幕或描述", "key_points_zh": [], "tags_zh": ["仅元信息蒸馏", "无法提炼"]}}
"""


# ----- The build function --------------------------------------------------


def _format_subtitle_for_prompt(analysis: SubtitleAnalysis, max_chars: int) -> str:
    """Format the subtitle block that goes into the prompt.

    We deliberately keep CC vs AI segments **visually separated** in the
    prompt so the LLM can apply the "CC first, AI supplementary" rule.
    Each section gets a header explaining its provenance.

    Per-source-kind sampling: each kind gets its own head+middle+tail
    pick from ``analysis.{cc,ai}_segments`` within the character budget.
    """
    if not analysis.cc_segments and not analysis.ai_segments:
        return "（无字幕）"

    # Per-kind budgets: CC gets the larger share since it's the primary
    # source. If a kind has fewer segments than its budget can hold,
    # the surplus stays unallocated — no need to redistribute.
    if analysis.has_cc and analysis.has_ai:
        cc_chars_budget = int(max_chars * 0.6)
        ai_chars_budget = max_chars - cc_chars_budget
    else:
        cc_chars_budget = ai_chars_budget = max_chars

    sections: list[str] = []
    if analysis.cc_segments:
        kept, kept_n, omitted_n = truncate_segment_list(
            analysis.cc_segments, cc_chars_budget,
            head_count=40, middle_count=40, tail_count=20,
        )
        joined = "\n".join(f"- {line}" for line in kept)
        header = f"## 人工/官方字幕（CC，{kept_n}/{len(analysis.cc_segments)} 段，优先信任）"
        if omitted_n > 0:
            header += " — 已采样（head + middle + tail）"
        sections.append(f"{header}\n{joined}")
    if analysis.ai_segments:
        kept, kept_n, omitted_n = truncate_segment_list(
            analysis.ai_segments, ai_chars_budget,
            head_count=25, middle_count=25, tail_count=10,
        )
        joined = "\n".join(f"- {line}" for line in kept)
        header = f"## AI 机翻字幕（AI，{kept_n}/{len(analysis.ai_segments)} 段，辅助校正）"
        if omitted_n > 0:
            header += " — 已采样（head + middle + tail）"
        sections.append(f"{header}\n{joined}")
    return "\n\n".join(sections)


def _subtitle_source_note(
    analysis: SubtitleAnalysis,
    subtitle_track_count: Optional[int] = None,
) -> str:
    """Build the human-readable subtitle-source note for the prompt.

    `subtitle_track_count` is an optional hint from the fetcher:
    it tells us how many distinct subtitle tracks the upstream video
    had (0 = none, 1 = single track, 2+ = multi-track). When the
    fetcher provides it we add explicit "single-track" / "no-track"
    language so the LLM is not confused by the bare "仅 CC" / "仅 AI"
    labels — those could otherwise look like the fetcher only emitted
    half the data instead of the video genuinely having one track.
    """
    if analysis.has_cc and analysis.has_ai:
        return "CC（人工/官方）+ AI（自动机翻）双源 — 采用 C 方案：以 CC 为主，AI 辅佐校正"
    if analysis.has_cc:
        if subtitle_track_count == 1:
            return "仅 CC（人工/官方字幕），单轨 — 无需合并策略，直接蒸馏"
        return "仅 CC（人工/官方字幕）— 无需合并"
    if analysis.has_ai:
        if subtitle_track_count == 1:
            return "仅 AI（自动机翻字幕），单轨 — 注意可能的机翻失真"
        return "仅 AI（自动机翻字幕）— 注意可能的机翻失真"
    if subtitle_track_count == 0:
        return "无字幕轨道（fetcher 明确返回 0 条字幕）"
    return "无字幕"


def build_bilibili_prompt(
    raw: RawItem,
    max_chars: int = DEFAULT_MAX_CHARS,
) -> str:
    """Pick the right bilibili prompt and assemble it.

    Decision tree:
      - If ``raw.content`` is empty / whitespace-only → fall back to
        the **meta-only** prompt (no subtitle to distill).
      - Otherwise, parse the subtitle, truncate if oversized, and
        assemble the **full** bilibili prompt.

    The meta-only branch is also the path we hit when subtitle quality
    is too poor to be useful — the caller (fetcher / pipeline) can
    detect that and pass ``content=""``.
    """
    content = (raw.content or "").strip()
    description = (raw.metadata or {}).get("description", "")
    if isinstance(description, str):
        description = description.strip()
    else:
        description = ""

    # Both video fetchers persist a markdown document. Use only its subtitle
    # block as a transcript, including when redistilling older saved items.
    sections = list(_SUBTITLE_SECTION_RE.finditer(content))
    if sections:
        section = sections[-1]
        if not description:
            _, _, description = content[:section.start()].partition("\n## 视频简介\n")
            description = description.strip()
        body = content[section.end():].strip()
        content = body.removeprefix("```\n").removesuffix("\n```") if body.startswith("```\n") else ""
    description = description[:min(max_chars, 6000)]

    platform_label, author_label = _labels_for(raw)

    if not content:
        return BILIBILI_META_ONLY_PROMPT.format(
            title_en=raw.title or "",
            description=description or "（无描述）",
            author=raw.author or "（未知）",
            author_label=author_label,
        )

    analysis = parse_subtitle(content)
    subtitle_block = _format_subtitle_for_prompt(analysis, max_chars - len(description))

    # The fetcher sets `subtitle_track_count` in metadata to tell us
    # how many distinct tracks the source video had. We surface this
    # to the LLM only in the single-track / zero-track cases where the
    # ambiguous "仅 CC" / "无字幕" wording could otherwise confuse
    # reasoning. The two-track + both-tags-present case (the C-plan
    # merge) doesn't need this extra signal.
    track_count_meta = (raw.metadata or {}).get("subtitle_track_count")
    track_count: Optional[int] = None
    if isinstance(track_count_meta, int) and track_count_meta >= 0:
        track_count = track_count_meta

    return BILIBILI_DISTILL_PROMPT.format(
        title_en=raw.title or "",
        description=description or "（无描述）",
        subtitle_source_note=_subtitle_source_note(analysis, track_count),
        subtitle_body=subtitle_block,
        platform_label=platform_label,
    )


# ----- Public helpers (re-exported for tests + distiller base) ------------


def should_use_bilibili_prompt(raw: RawItem) -> bool:
    """Decide whether this raw item should go through the video prompt.

    v0.2c: widened from B 站-only to all video transcripts (B 站 +
    YouTube) — the prompt machinery is shared, only the platform
    wording differs. Kept under the historical name because
    ``distillers/base.py`` and the tests import it as such.
    """
    return is_video_transcript(raw)


__all__ = [
    "DEFAULT_MAX_CHARS",
    "HEAD_CHARS",
    "MIDDLE_CHARS",
    "TAIL_CHARS",
    "BILIBILI_DISTILL_PROMPT",
    "BILIBILI_META_ONLY_PROMPT",
    "SubtitleAnalysis",
    "is_bilibili",
    "is_video_transcript",
    "parse_subtitle",
    "truncate_subtitle",
    "truncate_segment_list",
    "build_bilibili_prompt",
    "should_use_bilibili_prompt",
]
