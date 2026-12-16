"""Per-profile outbound choices. Settings never travel with a portable backup."""
from __future__ import annotations

from pydantic import ConfigDict, StrictBool, ValidationError

from prism_sidecar.models import _CamelBase
from prism_sidecar.store.meta import get_meta, set_meta

_KEY = "outbound_choices"


class Choices(_CamelBase):
    model_config = ConfigDict(extra="forbid")
    distillation: StrictBool
    vectors: StrictBool
    answers: StrictBool
    webhooks: StrictBool


async def read() -> Choices:
    value = await get_meta(_KEY)
    if value is None:
        # Preserve existing behaviour. Each service still needs its own
        # credentials, user action or explicit webhook registration.
        return Choices(distillation=True, vectors=True, answers=True, webhooks=True)
    try:
        return Choices.model_validate_json(value)
    except ValidationError:
        return Choices(distillation=False, vectors=False, answers=False, webhooks=False)


async def save(choices: Choices) -> Choices:
    await set_meta(_KEY, choices.model_dump_json())
    return choices
