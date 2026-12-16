/**
 * Zod schemas and inferred types for the M3/M4 chat contracts
 * (docs/specs/02-chat-dashboards.md, docs/specs/03-architecture.md §API).
 *
 * - REST: GET /api/conversations, GET /api/conversations/{id}
 * - SSE:  POST /api/chat events (meta / delta / tool_call / tool_result /
 *         dashboard / error / done). Every event payload is validated in
 *         `lib/sse.ts` before it reaches the UI.
 */

import { z } from "zod";

import { dashboardSchema } from "@/lib/widgets";

/** One row of GET /api/conversations (ordered by updated_at desc). */
export const conversationSchema = z.object({
  id: z.string(),
  title: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

export type Conversation = z.infer<typeof conversationSchema>;

/** Response envelope of GET /api/conversations (same convention as documents). */
export const conversationListResponseSchema = z.object({
  conversations: z.array(conversationSchema),
});

/** Message roles stored in a conversation (assistant messages are streamed). */
export const chatRoleSchema = z.enum(["user", "assistant"]);

export type ChatRole = z.infer<typeof chatRoleSchema>;

/** A persisted chat message (GET /api/conversations/{id}). */
export const chatMessageSchema = z.object({
  id: z.string(),
  role: chatRoleSchema,
  content: z.string(),
  created_at: z.string(),
});

export type ChatMessage = z.infer<typeof chatMessageSchema>;

/** Response of GET /api/conversations/{id}: conversation + its messages, asc. */
export const conversationDetailSchema = conversationSchema.extend({
  messages: z.array(chatMessageSchema),
});

export type ConversationDetail = z.infer<typeof conversationDetailSchema>;

/**
 * SSE event payloads (POST /api/chat). The event name travels in the SSE
 * `event:` field; these schemas validate the `data:` JSON of each event.
 */

/** `meta` — always the first event; carries the (new or existing) id. */
export const chatMetaEventSchema = z.object({
  conversation_id: z.string(),
});

export type ChatMetaEvent = z.infer<typeof chatMetaEventSchema>;

/** `delta` — one chunk of assistant text. */
export const chatDeltaEventSchema = z.object({
  content: z.string(),
});

export type ChatDeltaEvent = z.infer<typeof chatDeltaEventSchema>;

/** Tools exposed to the agent (spec 02 §Tools, frozen M3 + M4 enum). */
export const chatToolNameSchema = z.enum([
  "search_documents",
  "list_documents",
  "create_dashboard",
  "update_dashboard",
  "remove_widget",
]);

export type ChatToolName = z.infer<typeof chatToolNameSchema>;

/** `tool_call` — the agent is invoking a tool. */
export const chatToolCallEventSchema = z.object({
  name: chatToolNameSchema,
});

export type ChatToolCallEvent = z.infer<typeof chatToolCallEventSchema>;

/** `tool_result` — outcome of a tool invocation. */
export const chatToolResultEventSchema = z.object({
  name: chatToolNameSchema,
  ok: z.boolean(),
  summary: z.string(),
});

export type ChatToolResult = z.infer<typeof chatToolResultEventSchema>;

/** Actions carried by the `dashboard` SSE event (spec 02 §Tools, M4). */
export const dashboardActionSchema = z.enum([
  "created",
  "updated",
  "widget_removed",
]);

export type DashboardAction = z.infer<typeof dashboardActionSchema>;

/**
 * `dashboard` — a dashboard tool changed a dashboard (M4): the full frozen
 * DashboardView payload. Validated here so `lib/sse.ts` stays dashboard-
 * agnostic beyond the event dispatch.
 */
export const dashboardEventSchema = z.object({
  action: dashboardActionSchema,
  dashboard: dashboardSchema,
});

export type DashboardEvent = z.infer<typeof dashboardEventSchema>;

/** `error` — fatal stream error (the agent could not answer). */
export const chatErrorEventSchema = z.object({
  message: z.string(),
});

export type ChatErrorEvent = z.infer<typeof chatErrorEventSchema>;

/** `done` — the stream completed successfully (empty payload). */
export const chatDoneEventSchema = z.object({});

export type ChatDoneEvent = z.infer<typeof chatDoneEventSchema>;

/** Request body of POST /api/chat. `conversation_id: null` starts a new chat. */
export const chatRequestBodySchema = z.object({
  conversation_id: z.string().nullable(),
  message: z.string().min(1),
});

export type ChatRequestBody = z.infer<typeof chatRequestBodySchema>;
