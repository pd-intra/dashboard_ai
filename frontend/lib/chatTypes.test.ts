/**
 * Zod schemas for the M3/M4 chat contracts (lib/chatTypes.ts): every payload
 * crossing the wire (REST rows, SSE event data, the POST /api/chat request
 * body) must be accepted when it matches the frozen contract and rejected
 * when it deviates. Tests assert the contract, not backend internals.
 */

import { describe, expect, it } from "vitest";

import {
  chatDeltaEventSchema,
  chatDoneEventSchema,
  chatErrorEventSchema,
  chatMessageSchema,
  chatMetaEventSchema,
  chatRequestBodySchema,
  chatRoleSchema,
  chatToolCallEventSchema,
  chatToolNameSchema,
  chatToolResultEventSchema,
  conversationDetailSchema,
  conversationListResponseSchema,
  conversationSchema,
  dashboardActionSchema,
  dashboardEventSchema,
} from "@/lib/chatTypes";

describe("conversationSchema (GET /api/conversations rows)", () => {
  it("accepts a full conversation row", () => {
    const result = conversationSchema.safeParse({
      id: "conv-1",
      title: "Quarterly revenue",
      created_at: "2026-01-15T12:30:00.000Z",
      updated_at: "2026-01-15T12:31:00.000Z",
    });
    expect(result.success).toBe(true);
  });

  it.each(["id", "title", "created_at", "updated_at"])(
    "rejects a row missing %s",
    (field) => {
      const row: Record<string, unknown> = {
        id: "conv-1",
        title: "Quarterly revenue",
        created_at: "2026-01-15T12:30:00.000Z",
        updated_at: "2026-01-15T12:31:00.000Z",
      };
      delete row[field];
      expect(conversationSchema.safeParse(row).success).toBe(false);
    },
  );

  it("rejects a row with a non-string title", () => {
    const result = conversationSchema.safeParse({
      id: "conv-1",
      title: 42,
      created_at: "2026-01-15T12:30:00.000Z",
      updated_at: "2026-01-15T12:31:00.000Z",
    });
    expect(result.success).toBe(false);
  });
});

describe("conversationListResponseSchema", () => {
  it("accepts the {conversations: [...]} envelope", () => {
    const result = conversationListResponseSchema.safeParse({
      conversations: [
        {
          id: "conv-1",
          title: "Quarterly revenue",
          created_at: "2026-01-15T12:30:00.000Z",
          updated_at: "2026-01-15T12:31:00.000Z",
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  it("accepts an empty list", () => {
    expect(
      conversationListResponseSchema.safeParse({ conversations: [] }).success,
    ).toBe(true);
  });

  it("rejects the documents envelope (wrong convention)", () => {
    expect(
      conversationListResponseSchema.safeParse({ documents: [] }).success,
    ).toBe(false);
  });

  it("rejects a non-array conversations field", () => {
    expect(
      conversationListResponseSchema.safeParse({ conversations: "nope" })
        .success,
    ).toBe(false);
  });
});

describe("chatRoleSchema", () => {
  it.each(["user", "assistant"] as const)("accepts the %s role", (role) => {
    expect(chatRoleSchema.safeParse(role).success).toBe(true);
  });

  it.each(["system", "tool", "admin", ""])(
    "rejects the non-contract role %s",
    (role) => {
      expect(chatRoleSchema.safeParse(role).success).toBe(false);
    },
  );
});

describe("chatMessageSchema (persisted messages)", () => {
  it("accepts a full message", () => {
    const result = chatMessageSchema.safeParse({
      id: "msg-1",
      role: "assistant",
      content: "The total revenue is 42.",
      created_at: "2026-01-15T12:30:00.000Z",
    });
    expect(result.success).toBe(true);
  });

  it("rejects a message with an invalid role", () => {
    const result = chatMessageSchema.safeParse({
      id: "msg-1",
      role: "system",
      content: "hi",
      created_at: "2026-01-15T12:30:00.000Z",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a message without content", () => {
    const result = chatMessageSchema.safeParse({
      id: "msg-1",
      role: "user",
      created_at: "2026-01-15T12:30:00.000Z",
    });
    expect(result.success).toBe(false);
  });
});

describe("conversationDetailSchema (GET /api/conversations/{id})", () => {
  it("accepts a conversation with its messages", () => {
    const result = conversationDetailSchema.safeParse({
      id: "conv-1",
      title: "Quarterly revenue",
      created_at: "2026-01-15T12:30:00.000Z",
      updated_at: "2026-01-15T12:31:00.000Z",
      messages: [
        {
          id: "msg-1",
          role: "user",
          content: "What is the total revenue?",
          created_at: "2026-01-15T12:30:00.000Z",
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  it("rejects a detail without the messages array", () => {
    const result = conversationDetailSchema.safeParse({
      id: "conv-1",
      title: "Quarterly revenue",
      created_at: "2026-01-15T12:30:00.000Z",
      updated_at: "2026-01-15T12:31:00.000Z",
    });
    expect(result.success).toBe(false);
  });
});

describe("chatMetaEventSchema", () => {
  it("accepts an event carrying the conversation id", () => {
    expect(
      chatMetaEventSchema.safeParse({ conversation_id: "conv-1" }).success,
    ).toBe(true);
  });

  it("rejects an event without conversation_id", () => {
    expect(chatMetaEventSchema.safeParse({}).success).toBe(false);
  });

  it("rejects a non-string conversation_id", () => {
    expect(
      chatMetaEventSchema.safeParse({ conversation_id: 7 }).success,
    ).toBe(false);
  });
});

describe("chatDeltaEventSchema", () => {
  it("accepts a text chunk", () => {
    expect(chatDeltaEventSchema.safeParse({ content: "Hello" }).success).toBe(
      true,
    );
  });

  it("accepts an empty chunk (no min length on the contract)", () => {
    expect(chatDeltaEventSchema.safeParse({ content: "" }).success).toBe(true);
  });

  it("rejects a non-string content", () => {
    expect(chatDeltaEventSchema.safeParse({ content: 42 }).success).toBe(false);
  });

  it("rejects an event without content", () => {
    expect(chatDeltaEventSchema.safeParse({}).success).toBe(false);
  });
});

describe("chatToolNameSchema (spec 02 §Tools)", () => {
  it.each(["search_documents", "list_documents"] as const)(
    "accepts the M3 tool %s",
    (name) => {
      expect(chatToolNameSchema.safeParse(name).success).toBe(true);
    },
  );

  it.each(["send_email", "delete_documents", "Search_Documents", ""])(
    "rejects the non-contract tool %s",
    (name) => {
      expect(chatToolNameSchema.safeParse(name).success).toBe(false);
    },
  );

  it.each(["create_dashboard", "update_dashboard", "remove_widget"] as const)(
    "accepts the M4 tool %s",
    (name) => {
      expect(chatToolNameSchema.safeParse(name).success).toBe(true);
    },
  );

  it("accepts exactly the five frozen tool names and nothing else", () => {
    const frozen = [
      "search_documents",
      "list_documents",
      "create_dashboard",
      "update_dashboard",
      "remove_widget",
    ];
    for (const name of frozen) {
      expect(chatToolNameSchema.safeParse(name).success).toBe(true);
    }
    // A dashboard-adjacent name outside the whitelist must be rejected.
    expect(chatToolNameSchema.safeParse("delete_dashboard").success).toBe(
      false,
    );
  });
});

describe("dashboardActionSchema (M4 dashboard events)", () => {
  it.each(["created", "updated", "widget_removed"] as const)(
    "accepts the frozen action %s",
    (action) => {
      expect(dashboardActionSchema.safeParse(action).success).toBe(true);
    },
  );

  it.each(["deleted", "renamed", "CREATED", ""])(
    "rejects the non-contract action %s",
    (action) => {
      expect(dashboardActionSchema.safeParse(action).success).toBe(false);
    },
  );
});

describe("dashboardEventSchema (SSE `dashboard` event)", () => {
  /** Frozen DashboardView row (widgets carry ids — persisted shape). */
  const DASHBOARD = {
    id: "dash-1",
    title: "Sales dashboard",
    conversation_id: "conv-1",
    widgets: [
      {
        id: "widget-1",
        type: "bar",
        title: "Sales per month",
        data: [{ label: "Jan", value: 120 }],
        config: null,
      },
    ],
    created_at: "2026-01-15T12:30:00.000Z",
    updated_at: "2026-01-16T09:00:00.000Z",
  };

  it("accepts an action + dashboard payload", () => {
    const result = dashboardEventSchema.safeParse({
      action: "created",
      dashboard: DASHBOARD,
    });
    expect(result.success).toBe(true);
    expect(result.success && result.data).toEqual({
      action: "created",
      dashboard: DASHBOARD,
    });
  });

  it("strips the extra type key echoed by the backend wire format", () => {
    const result = dashboardEventSchema.safeParse({
      type: "dashboard",
      action: "updated",
      dashboard: DASHBOARD,
    });
    expect(result.success).toBe(true);
    expect(result.success && result.data).not.toHaveProperty("type");
  });

  it("rejects an unknown action", () => {
    expect(
      dashboardEventSchema.safeParse({
        action: "deleted",
        dashboard: DASHBOARD,
      }).success,
    ).toBe(false);
  });

  it("rejects a payload without a dashboard", () => {
    expect(
      dashboardEventSchema.safeParse({ action: "created" }).success,
    ).toBe(false);
  });

  it("rejects a dashboard whose widgets are input specs (no id)", () => {
    expect(
      dashboardEventSchema.safeParse({
        action: "created",
        dashboard: {
          ...DASHBOARD,
          widgets: [{ type: "kpi", title: "No id", data: [{ value: 1 }] }],
        },
      }).success,
    ).toBe(false);
  });

  it("rejects an empty event payload", () => {
    expect(dashboardEventSchema.safeParse({}).success).toBe(false);
  });
});

describe("chatToolCallEventSchema", () => {
  it("accepts a call to a known tool", () => {
    expect(
      chatToolCallEventSchema.safeParse({ name: "search_documents" }).success,
    ).toBe(true);
  });

  it("rejects a call to an unknown tool", () => {
    expect(
      chatToolCallEventSchema.safeParse({ name: "run_sql" }).success,
    ).toBe(false);
  });

  it("rejects a call without a name", () => {
    expect(chatToolCallEventSchema.safeParse({}).success).toBe(false);
  });
});

describe("chatToolResultEventSchema", () => {
  it("accepts a successful result", () => {
    expect(
      chatToolResultEventSchema.safeParse({
        name: "search_documents",
        ok: true,
        summary: "3 matching chunks",
      }).success,
    ).toBe(true);
  });

  it("accepts a failed result", () => {
    expect(
      chatToolResultEventSchema.safeParse({
        name: "list_documents",
        ok: false,
        summary: "vector store unavailable",
      }).success,
    ).toBe(true);
  });

  it("rejects a non-boolean ok", () => {
    expect(
      chatToolResultEventSchema.safeParse({
        name: "search_documents",
        ok: "yes",
        summary: "x",
      }).success,
    ).toBe(false);
  });

  it("rejects a result without summary", () => {
    expect(
      chatToolResultEventSchema.safeParse({
        name: "search_documents",
        ok: true,
      }).success,
    ).toBe(false);
  });
});

describe("chatErrorEventSchema", () => {
  it("accepts a fatal error message", () => {
    expect(
      chatErrorEventSchema.safeParse({ message: "LLM exploded" }).success,
    ).toBe(true);
  });

  it("rejects an error without a message", () => {
    expect(chatErrorEventSchema.safeParse({}).success).toBe(false);
  });
});

describe("chatDoneEventSchema", () => {
  it("accepts the empty payload object", () => {
    expect(chatDoneEventSchema.safeParse({}).success).toBe(true);
  });

  it("ignores extra keys (default strip behaviour)", () => {
    expect(chatDoneEventSchema.safeParse({ extra: 1 }).success).toBe(true);
  });

  it("rejects a non-object payload", () => {
    expect(chatDoneEventSchema.safeParse("done").success).toBe(false);
    expect(chatDoneEventSchema.safeParse(42).success).toBe(false);
  });
});

describe("chatRequestBodySchema (POST /api/chat)", () => {
  it("accepts a message for a new conversation", () => {
    expect(
      chatRequestBodySchema.safeParse({
        conversation_id: null,
        message: "Hello",
      }).success,
    ).toBe(true);
  });

  it("accepts a message for an existing conversation", () => {
    expect(
      chatRequestBodySchema.safeParse({
        conversation_id: "conv-1",
        message: "Hello",
      }).success,
    ).toBe(true);
  });

  it("rejects an empty message (min length 1)", () => {
    expect(
      chatRequestBodySchema.safeParse({
        conversation_id: null,
        message: "",
      }).success,
    ).toBe(false);
  });

  it("requires the conversation_id key (nullable, not optional)", () => {
    expect(chatRequestBodySchema.safeParse({ message: "Hello" }).success).toBe(
      false,
    );
  });

  it("rejects a non-string, non-null conversation_id", () => {
    expect(
      chatRequestBodySchema.safeParse({
        conversation_id: 7,
        message: "Hello",
      }).success,
    ).toBe(false);
  });
});
