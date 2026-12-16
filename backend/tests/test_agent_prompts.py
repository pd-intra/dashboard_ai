"""System prompt spot-checks (spec 02 §Agent: rules in English).

Cheap, non-brittle coverage: each M3 rule (1–6) keeps a distinctive
substring of its wording, and the M4 dashboard rules (7–9) mention the
dashboard tools and the widget-type whitelist. Full-text matching is
deliberately avoided — only behaviorally significant fragments are pinned.
"""

from app.agent.prompts import SYSTEM_PROMPT

# Distinctive substrings of the M3 rules 1–6 (role, search-first, citing,
# no invention, user language, concision, markdown formatting).
M3_RULE_FRAGMENTS = [
    "BI (business intelligence) agent",
    "Search before answering whenever the answer depends on document content",
    "CITE your sources",
    "Never invent facts, numbers or sources",
    "Reply in the language of the user's latest message",
    "Be concise and factual",
    "Format answers in markdown where useful",
]

# M4 dashboard rules: the write tools and the widget-type whitelist.
M4_RULE_FRAGMENTS = [
    "create_dashboard",
    "update_dashboard",
    "remove_widget",
    "bar|line|pie|area|kpi|table",
    "FLAT objects",
]


def test_system_prompt_keeps_m3_rules_and_mentions_dashboard_rules() -> None:
    """Rules 1–6 survive verbatim (spot-check) and the M4 dashboard
    rules (tools + widget contract) are present."""
    for fragment in M3_RULE_FRAGMENTS + M4_RULE_FRAGMENTS:
        assert fragment in SYSTEM_PROMPT, f"missing prompt fragment: {fragment!r}"
