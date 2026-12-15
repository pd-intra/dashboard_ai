"""LLM structuring unit tests (spec 01 step 4): valid JSON -> ExtractionResult,
fenced ```json blocks tolerated, ONE retry on invalid JSON then
StructuringError, missing array keys -> empty, empty input -> no LLM call,
input truncated to MAX_INPUT_CHARS.

The chat model is a deterministic ``FakeChatModel`` (conftest); the real
``structure_text`` code path runs. No network, no real LLM.
"""

import json

import pytest
from app.ingestion import structuring
from app.ingestion.structuring import StructuringError, structure_text
from conftest import CANNED_EXTRACTION, FakeChatModel

VALID_EXTRACTION_JSON = json.dumps(CANNED_EXTRACTION)


def install_fake_model(
    monkeypatch: pytest.MonkeyPatch, replies: list[str | BaseException]
) -> FakeChatModel:
    """Patch the structuring module's model factory with a fake model."""
    model = FakeChatModel(replies)
    monkeypatch.setattr(structuring, "build_chat_model", lambda config: model)
    return model


async def test_valid_json_is_parsed_into_extraction_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A valid JSON reply is validated into the frozen ExtractionResult."""
    model = install_fake_model(monkeypatch, [VALID_EXTRACTION_JSON])

    result = await structure_text("Acme Corp reported revenue of 42.5 EUR.")

    assert result == structuring.ExtractionResult.model_validate(CANNED_EXTRACTION)
    assert result.entities[0].name == "Acme Corp"
    assert result.metrics[0].value == 42.5
    assert result.tables[0].headers == ["Region", "Total"]
    assert result.facts == ["Acme Corp reported revenue of 42.5 EUR in Q1"]
    assert model.call_count == 1


async def test_fenced_json_block_is_tolerated(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A reply wrapped in a ```json fence (despite the prompt) still parses."""
    fenced = f"Here you go:\n```json\n{VALID_EXTRACTION_JSON}\n```\nDone."
    install_fake_model(monkeypatch, [fenced])

    result = await structure_text("some text")

    assert result.facts == ["Acme Corp reported revenue of 42.5 EUR in Q1"]


async def test_json_embedded_in_prose_is_tolerated(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Unfenced prose around a JSON object is stripped to the object."""
    prose = f"Sure! {VALID_EXTRACTION_JSON} Hope that helps."
    install_fake_model(monkeypatch, [prose])

    result = await structure_text("some text")

    assert result.entities[0].type == "company"


async def test_invalid_json_retries_exactly_once_then_raises(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Invalid JSON triggers ONE retry; still invalid -> StructuringError
    after exactly two model invocations (spec 01: invalid JSON after retry)."""
    model = install_fake_model(monkeypatch, ["this is not JSON at all"])

    with pytest.raises(StructuringError):
        await structure_text("some text")

    assert model.call_count == 2


async def test_invalid_then_valid_reply_succeeds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The retry recovers: an invalid first reply followed by valid JSON
    yields the extraction result (two invocations)."""
    model = install_fake_model(monkeypatch, ["not json", VALID_EXTRACTION_JSON])

    result = await structure_text("some text")

    assert result.metrics[0].name == "Revenue"
    assert model.call_count == 2


async def test_schema_mismatch_retries_then_raises(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Valid JSON but wrong schema (entities not a list) is a validation
    error: one retry, then StructuringError."""
    model = install_fake_model(
        monkeypatch, ['{"entities": "oops", "metrics": [], "tables": [], "facts": []}']
    )

    with pytest.raises(StructuringError):
        await structure_text("some text")

    assert model.call_count == 2


async def test_missing_array_keys_are_treated_as_empty(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A reply missing some arrays (e.g. only facts) validates with the
    missing keys defaulting to empty lists."""
    install_fake_model(monkeypatch, ['{"facts": ["one fact"]}'])

    result = await structure_text("some text")

    assert result.facts == ["one fact"]
    assert result.entities == []
    assert result.metrics == []
    assert result.tables == []


@pytest.mark.parametrize("text", ["", "   ", "\n\t  \n"])
async def test_empty_text_skips_llm_call(
    monkeypatch: pytest.MonkeyPatch, text: str
) -> None:
    """Empty/whitespace text returns an empty ExtractionResult WITHOUT any
    model invocation (nothing to structure)."""
    model = install_fake_model(monkeypatch, [VALID_EXTRACTION_JSON])

    result = await structure_text(text)

    assert result == structuring.ExtractionResult()
    assert model.call_count == 0


async def test_input_is_truncated_to_max_chars(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Only the first ``MAX_INPUT_CHARS`` characters of the document reach
    the prompt (bounded prompt size, structuring module docstring)."""
    marker = "TAIL_MARKER_SHOULD_NOT_APPEAR"
    text = "A" * structuring.MAX_INPUT_CHARS + marker
    model = install_fake_model(monkeypatch, [VALID_EXTRACTION_JSON])

    await structure_text(text)

    assert model.call_count == 1
    prompt = model.prompts[0]
    assert marker not in prompt
    assert "A" * structuring.MAX_INPUT_CHARS in prompt
    # The prompt embeds the bounded text between the <<< / >>> markers.
    assert f"<<<\n{text[: structuring.MAX_INPUT_CHARS]}\n>>>" in prompt
