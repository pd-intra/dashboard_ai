"""Shared fixtures for the backend test suite (M0 health, M1 ingestion, M2 LLM).

Isolation strategy: every test runs against a temporary data directory and
a temporary SQLite database. The module-level SQLAlchemy engine/session
factories are replaced (including the names already bound inside
``app.services.documents`` and ``app.ingestion.pipeline``), so the
repository-root ``data/`` directory is never touched.

Heavy seams are stubbed for speed: no ``ProcessPoolExecutor`` is spawned,
PaddleOCR is never loaded (``app.ingestion.ocr.ocr_image`` returns a canned
string) and no LLM is ever called (``app.ingestion.structuring`` builds a
deterministic in-memory fake chat model — see ``fake_structuring_llm``).
Real-OCR and real-LLM end-to-end coverage lives in the developer's live
validation, not in pytest.
"""

import asyncio
import json
import threading
from collections.abc import AsyncIterator, Callable, Iterator, Sequence
from pathlib import Path
from typing import Any

import app.db as app_db
import pytest
from app.agent import graph as agent_graph
from app.config import settings
from app.ingestion import ocr, pipeline, structuring
from app.main import app
from app.services import documents as document_service
from fastapi.testclient import TestClient
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, AIMessageChunk, BaseMessage
from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult
from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker, create_async_engine

# Text returned by the stubbed OCR engine (``ocr.ocr_image``).
CANNED_OCR_TEXT = "CANNED OCR TEXT"

# Text returned by the gated extraction fake (``gated_extraction`` fixture).
GATED_EXTRACTION_TEXT = "GATED EXTRACTION TEXT"

# Canned LLM structuring output (spec 01 step 4 frozen contract): the fake
# chat model returns this JSON, so the real structuring/parsing code runs.
CANNED_EXTRACTION: dict[str, Any] = {
    "entities": [{"name": "Acme Corp", "type": "company"}],
    "metrics": [
        {
            "name": "Revenue",
            "value": 42.5,
            "unit": "EUR",
            "context": "Q1 total",
        }
    ],
    "tables": [
        {
            "title": "Sales",
            "headers": ["Region", "Total"],
            "rows": [["North", "42"]],
        }
    ],
    "facts": ["Acme Corp reported revenue of 42.5 EUR in Q1"],
}
CANNED_EXTRACTION_JSON = json.dumps(CANNED_EXTRACTION)


class FakeChatModel:
    """Deterministic in-memory stand-in for a LangChain chat model.

    ``replies`` are returned in order (the last one repeats for extra calls).
    A reply may be a ``str`` (returned as message content), a callable taking
    the prompt, or a ``BaseException`` instance (raised instead of a reply).
    Every prompt is recorded so tests can inspect what was sent.
    """

    def __init__(
        self,
        replies: Sequence[str | Callable[[str], str] | BaseException],
    ) -> None:
        self._replies = list(replies)
        self.prompts: list[str] = []

    @property
    def call_count(self) -> int:
        """Number of ``ainvoke`` calls received so far."""
        return len(self.prompts)

    async def ainvoke(self, prompt: str) -> AIMessage:
        self.prompts.append(prompt)
        reply: str | Callable[[str], str] | BaseException = self._replies[
            min(len(self.prompts) - 1, len(self._replies) - 1)
        ]
        if callable(reply):
            reply = reply(prompt)
        if isinstance(reply, BaseException):
            raise reply
        return AIMessage(content=reply)


@pytest.fixture(autouse=True)
def isolated_app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    """Redirect settings and the database to a per-test temporary location.

    Yields the temporary data directory. Tests that use the ``client``
    fixture get full engine disposal through the TestClient lifespan
    shutdown; the autouse ``dispose_db_engine`` fixture covers the rest
    (see its docstring).
    """
    data_dir = tmp_path / "data"
    monkeypatch.setattr(settings, "data_dir", data_dir)

    engine: AsyncEngine = create_async_engine(
        f"sqlite+aiosqlite:///{data_dir / 'app.db'}"
    )
    # Attach the production connect listener to the test engine as well:
    # FTS5, the sqlite-vec extension and the foreign-key pragma then behave
    # exactly like production, so the search/indexing tests exercise the
    # real virtual tables (nothing is stubbed).
    event.listen(engine.sync_engine, "connect", app_db._configure_sqlite_connection)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    # Patch every binding: the module attributes plus the names already
    # imported into the service and pipeline modules.
    monkeypatch.setattr(app_db, "engine", engine)
    monkeypatch.setattr(app_db, "session_factory", session_factory)
    monkeypatch.setattr(pipeline, "session_factory", session_factory)
    monkeypatch.setattr(document_service, "session_factory", session_factory)

    yield data_dir


@pytest.fixture(autouse=True)
async def dispose_db_engine(isolated_app: Path) -> AsyncIterator[None]:
    """Dispose the per-test engine at teardown.

    ``isolated_app`` only guarantees disposal through the TestClient
    lifespan shutdown (tests using the ``client`` fixture). Without it the
    engine — and the aiosqlite worker threads behind its pooled connections
    — outlives the test's event loop: when the objects are garbage-collected
    afterwards the worker threads crash with ``RuntimeError: Event loop is
    closed`` (surfacing as ``PytestUnhandledThreadExceptionWarning``).
    Disposing here closes every connection while the test's loop is still
    alive, for every test regardless of whether it uses ``client``.

    Depends on ``isolated_app`` so it is set up afterwards (torn down
    before it): ``app_db.engine`` is still the patched test engine at this
    point, never the production one.
    """
    yield
    await app_db.engine.dispose()


@pytest.fixture(autouse=True)
def fast_pipeline(monkeypatch: pytest.MonkeyPatch) -> None:
    """Stub the heavy ingestion seams so tests stay fast and in-process.

    - ``_get_extractor_pool`` returns ``None``: ``run_in_executor(None, ...)``
      then uses the event loop's default thread pool instead of spawning a
      ``spawn``-context worker process.
    - ``ocr_image`` returns canned text: PaddleOCR is never imported/loaded.
    """
    monkeypatch.setattr(pipeline, "_get_extractor_pool", lambda: None)
    monkeypatch.setattr(ocr, "ocr_image", lambda path: CANNED_OCR_TEXT)


@pytest.fixture(autouse=True)
def fake_structuring_llm(
    monkeypatch: pytest.MonkeyPatch,
) -> FakeChatModel:
    """Stub the LLM factory used by structuring with a deterministic fake.

    The real ``app.ingestion.structuring.structure_text`` code runs (prompt
    building, JSON parsing, retry) against ``FakeChatModel``, which replies
    with ``CANNED_EXTRACTION_JSON``. No network, no real LLM. Tests that need
    different structuring behavior patch ``structuring.build_chat_model``
    again (or ``pipeline.structure_text``) with their own fake.
    """
    model = FakeChatModel([CANNED_EXTRACTION_JSON])
    monkeypatch.setattr(structuring, "build_chat_model", lambda config: model)
    return model


@pytest.fixture()
def gated_extraction(monkeypatch: pytest.MonkeyPatch) -> Iterator[threading.Event]:
    """Block extraction on an event so tests can observe mid-flight states.

    ``pipeline._extract_sync`` is replaced by a fake that waits on the
    yielded event (bounded) and then returns canned text. Tests must set
    the event to let processing finish.
    """
    gate = threading.Event()

    def fake_extract(path: Path, file_type: str) -> str:
        gate.wait(timeout=10)
        return GATED_EXTRACTION_TEXT

    monkeypatch.setattr(pipeline, "_extract_sync", fake_extract)
    yield gate


@pytest.fixture()
def client(isolated_app: Path) -> Iterator[TestClient]:
    """Return a TestClient bound to the FastAPI application.

    Depends on ``isolated_app`` so the temporary database is always in
    place before the lifespan startup runs, and so the lifespan shutdown
    (engine disposal) happens before fixture teardown restores settings.
    """
    with TestClient(app) as test_client:
        yield test_client


class ScriptedChatModel(BaseChatModel):
    """Deterministic chat model driven by a fixed script of turns.

    Each turn is a list of items consumed in order by ``_astream``:

    - ``("text", str)``: yields one text delta chunk;
    - ``("tool", name, args)``: yields one chunk carrying a tool call
      (``args`` is a dict, serialized as the tool-call args JSON);
    - ``("sleep", seconds)``: pauses the stream (exercises keep-alive);
    - ``("boom", str)``: raises ``RuntimeError(message)`` mid-stream
      (exercises the SSE ``error`` event).

    The last script entry repeats for further calls, so a multi-round
    agent loop (tool call -> answer) terminates only via its own script.
    Every received message list is recorded in ``recorded``; the tool
    names passed to ``bind_tools`` are recorded in ``bound_tools``.
    """

    script: list[list[tuple[Any, ...]]] = []
    call_index: int = 0
    recorded: list[list[BaseMessage]] = []
    bound_tools: list[str] = []

    @property
    def _llm_type(self) -> str:
        return "scripted-chat-model"

    def bind_tools(self, tools: Any, **kwargs: Any) -> Any:
        # The agent node binds the tool set on every run; the default
        # BaseChatModel implementation raises, so record and pass through.
        self.bound_tools = [getattr(t, "name", str(t)) for t in tools]
        return self

    def _turn(self) -> list[tuple[Any, ...]]:
        return self.script[min(self.call_index, len(self.script) - 1)]

    def _generate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: Any = None,
        **kwargs: Any,
    ) -> Any:
        raise NotImplementedError("scripted fake only implements the async API")

    async def _agenerate(self, messages: list[BaseMessage], **kwargs: Any) -> Any:
        # The agent node calls ``ainvoke``; LangChain routes it here. The
        # whole turn is aggregated into a single message (text joined,
        # tool items as tool calls).
        self.recorded.append(list(messages))
        turn = self._turn()
        self.call_index += 1
        content = "".join(item[1] for item in turn if item[0] == "text")
        tool_calls = [
            {
                "name": item[1],
                "args": item[2],
                "id": f"call-{self.call_index}",
                "type": "tool_call",
            }
            for item in turn
            if item[0] == "tool"
        ]
        return ChatResult(
            generations=[
                ChatGeneration(
                    message=AIMessage(content=content, tool_calls=tool_calls)
                )
            ]
        )

    async def _astream(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: Any = None,
        **kwargs: Any,
    ) -> Any:
        self.recorded.append(list(messages))
        turn = self._turn()
        self.call_index += 1
        for item in turn:
            kind = item[0]
            if kind == "text":
                yield ChatGenerationChunk(message=AIMessageChunk(content=item[1]))
            elif kind == "tool":
                yield ChatGenerationChunk(
                    message=AIMessageChunk(
                        content="",
                        tool_call_chunks=[
                            {
                                "name": item[1],
                                "args": json.dumps(item[2]),
                                "id": f"call-{self.call_index}",
                                "index": 0,
                            }
                        ],
                    )
                )
            elif kind == "sleep":
                await asyncio.sleep(item[1])
            elif kind == "boom":
                raise RuntimeError(item[1])


@pytest.fixture()
def scripted_chat(
    monkeypatch: pytest.MonkeyPatch,
) -> Callable[[list[list[tuple[Any, ...]]]], ScriptedChatModel]:
    """Install a :class:`ScriptedChatModel` as the agent's model factory.

    The graph fetches the model from ``build_chat_model`` on every run
    (hot reload); patching that seam means the real LangGraph agent graph
    runs against the deterministic script. No real LLM is ever contacted.

    Returns the installer: ``model = scripted_chat([[("text", "hi")]])``.
    """

    def install(script: list[list[tuple[Any, ...]]]) -> ScriptedChatModel:
        model = ScriptedChatModel(script=script)
        monkeypatch.setattr(agent_graph, "build_chat_model", lambda config: model)
        return model

    return install
