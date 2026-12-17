"""Local retrieval over admitted, current project records."""

import json
import re
import unicodedata

from prism_sidecar import agents
from prism_sidecar.store._tx import write_transaction


def words(text: str) -> set[str]:
    tokens = set()
    for word in re.findall(r"[\u3400-\u9fff]+|[^\W_\u3400-\u9fff]+", unicodedata.normalize("NFKC", text).casefold()):
        if len(word) > 1 and "\u3400" <= word[0] <= "\u9fff":
            tokens.update(word[i : i + 2] for i in range(len(word) - 1))
        elif word not in {"a", "the", "of", "to", "on", "in", "for", "is", "and", "how", "do", "i", "what"}:
            tokens.add(word)
    return tokens


def rank(item: agents.Submission, terms: set[str]) -> tuple:
    content = item.content
    task = words(content.task)
    text = " ".join(content.model_dump(exclude={"request_id"}).values())
    hits = terms & words(text)
    return (len(hits), len(task & terms), bool(item.confirmed_at), item.edited_at or item.created_at, item.id)


def size(value: dict) -> int:
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")))


def ranked(rows: list, query: str, *, literal: bool = False) -> list[agents.Submission]:
    terms = words(query)
    matches = []
    for row in rows:
        item = agents.Submission.model_validate_json(row[0])
        score = rank(item, terms)
        exact = literal and query.casefold() in " ".join([item.author, *item.content.model_dump().values()]).casefold()
        if score[0] or exact:
            matches.append(((exact, *score), item))
    return [item for _, item in sorted(matches, key=lambda pair: pair[0], reverse=True)]


async def context(token: str, task: str, limit: int, budget: int) -> dict:
    async with write_transaction() as tx:
        grant = await agents.authorize(tx, token)
        rows = await tx.execute_fetchall(
            """SELECT snapshot FROM agent_records
            WHERE project_id=? AND json_extract(snapshot,'$.state')='accepted'""",
            (grant.project_id,),
        )
    matches = ranked(rows, task)
    outcomes: dict[str, set[str]] = {}
    for item in matches:
        if isinstance(item.content, agents.Experience):
            outcomes.setdefault(item.content.task.casefold(), set()).add(item.content.result.strip().casefold())
    result = {"status": "matches" if matches else "insufficient", "records": [], "truncated": False}
    for item in matches:
        if len(result["records"]) >= limit:
            result["truncated"] = True
            break
        data = item.model_dump(by_alias=True)
        data["missing"] = [k for k in ("method", "result", "verification", "limitations") if not data["content"].get(k)]
        data["differentResults"] = len(outcomes.get(item.content.task.casefold(), ())) > 1
        result["records"].append(data)
        if size(result) > budget:
            result["truncated"] = True
            # Keep the stable citation for follow-up. Never present cut-off qualifications as complete.
            result["records"][-1] = {
                "id": item.id,
                "revision": item.revision,
                "citationOnly": True,
                "differentResults": data["differentResults"],
            }
            if size(result) > budget:
                result["records"].pop()
                break
    return result
