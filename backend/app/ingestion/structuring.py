"""LLM structuring step (spec 01 step 4): text -> frozen extraction JSON.

Runs in-process as an async call (unlike the CPU-bound parsing/OCR steps,
which run in a dedicated worker process). The input text is truncated to a
bounded size so one huge document cannot blow up the prompt. The model output
is validated against :class:`app.schemas.ExtractionResult` with ONE retry on
invalid JSON/schema mismatch (spec 01: "invalid JSON after retry").
"""

import json
import logging
import re
from typing import Any

from app.llm.factory import build_chat_model
from app.llm.registry import llm_registry
from app.schemas import ExtractionResult

logger = logging.getLogger(__name__)

# Upper bound on the input text sent to the LLM (~6k tokens). Enough for the
# key facts of a typical business document; bounds prompt size and cost.
MAX_INPUT_CHARS = 24_000

# Total attempts: one initial call plus one retry on invalid output.
_ATTEMPTS = 2

# Matches a ```...``` / ```json ... ``` fenced block.
_FENCE_RE = re.compile(r"```(?:json)?\s*(.*?)\s*```", re.DOTALL)

_PROMPT_TEMPLATE = """\
You are a document structuring assistant. Extract structured information \
from the document text below.

Respond with ONLY a JSON object matching this exact schema (no markdown \
fences, no commentary):
{{
  "entities": [{{"name": "...", "type": "..."}}],
  "metrics": [{{"name": "...", "value": 123.4, "unit": "EUR", "context": "..."}}],
  "tables": [{{"title": "...", "headers": ["..."], "rows": [["..."]]}}],
  "facts": ["..."]
}}
All four keys must be present; arrays may be empty. Use null for unknown \
unit/context/title values.

Document text:
<<<
{text}
>>>"""


class StructuringError(RuntimeError):
    """The LLM output was invalid even after the retry."""


def _build_prompt(text: str) -> str:
    """Build the English structuring prompt with a bounded input."""
    return _PROMPT_TEMPLATE.format(text=text[:MAX_INPUT_CHARS])


def _content_to_text(content: Any) -> str:
    """Flatten a LangChain message content (str or content blocks) to text."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                parts.append(str(block.get("text", "")))
            elif isinstance(block, str):
                parts.append(block)
        return "\n".join(parts)
    return str(content)


def _extract_json_text(raw: str) -> str:
    """Isolate the JSON object from a raw model reply (fences tolerated)."""
    text = raw.strip()
    fenced = _FENCE_RE.search(text)
    if fenced:
        return fenced.group(1)
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        return text[start : end + 1]
    return text


def _parse_result(raw: str) -> ExtractionResult:
    """Parse and validate the model reply; raises on invalid JSON/schema."""
    data = json.loads(_extract_json_text(raw))
    return ExtractionResult.model_validate(data)


async def structure_text(text: str) -> ExtractionResult:
    """Structure extracted document text into the frozen contract.

    The chat model is fetched from the registry **per call** (hot config).

    Raises:
        LLMNotConfiguredError: no model configured (propagated from factory).
        StructuringError: invalid JSON/schema after one retry.
        Other provider errors (unreachable, auth, ...) propagate to the caller.
    """
    if not text.strip():
        # Nothing to structure: an empty result keeps the document ready.
        return ExtractionResult()

    model = build_chat_model(llm_registry.config)
    prompt = _build_prompt(text)
    last_error: ValueError | None = None
    for attempt in range(1, _ATTEMPTS + 1):
        try:
            response = await model.ainvoke(prompt)
            return _parse_result(_content_to_text(response.content))
        except ValueError as exc:
            # Covers JSONDecodeError and pydantic ValidationError: one retry.
            last_error = exc
            logger.warning(
                "Invalid LLM structuring output (attempt %d/%d): %s",
                attempt,
                _ATTEMPTS,
                exc,
            )
    raise StructuringError(f"invalid JSON after retry: {last_error}") from last_error
