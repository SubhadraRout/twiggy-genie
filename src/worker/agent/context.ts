import type { D1Database, Env } from '../env';
import type { User } from '../db';
import type { Allergen, Diet } from '../../shared/core';
import { executeTool } from '../tools';
import { fail, type ToolResult } from '../commerce';
import { isAffirmative } from './parse';

export interface ConversationState {
  pending_confirmation_id?: string | null;
  pending_total?: number | null;
  pending_requires_extra?: boolean;
  offered_usual?: boolean;
  /** Allergens the user stated in this chat. They stay in force for the whole conversation. */
  chat_allergens?: Allergen[];
  /** A narrower diet the user stated in this chat (never widens the profile diet). */
  chat_diet?: Diet | null;
}

export interface RemovedUnsafeItem {
  dish_id: string;
  name: string;
  allergens: string[];
  reasons?: string[];
}

export interface ToolTrace {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  ok: boolean;
  duration_ms: number;
  result: ToolResult;
}

export type AgentEvent =
  | { type: 'tool_call'; id: string; name: string; arguments: Record<string, unknown> }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; duration_ms: number; result: ToolResult }
  | { type: 'delta'; text: string }
  | { type: 'notice'; message: string }
  | { type: 'cart'; cart: Record<string, unknown> }
  | { type: 'order'; order: Record<string, unknown> };

export interface AgentContext {
  db: D1Database;
  env: Env | undefined;
  user: User;
  conversationId: string;
  state: ConversationState;
  trace: ToolTrace[];
  usage: { input_tokens: number; output_tokens: number };
  allowPlaceOrder: boolean;
  newAllergens: Allergen[];
  newDietRestriction: boolean;
  removedUnsafeItems: RemovedUnsafeItem[];
  planner: 'llm' | 'local';
  order: Record<string, unknown> | null;
  emit: (event: AgentEvent) => Promise<void> | void;
  callTool: (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;
}

export function createAgentContext(params: {
  db: D1Database;
  env: Env | undefined;
  user: User;
  conversationId: string;
  state: ConversationState;
  userText: string;
  newAllergens?: Allergen[];
  newDietRestriction?: boolean;
  removedUnsafeItems?: RemovedUnsafeItem[];
  emit: (event: AgentEvent) => Promise<void> | void;
}): AgentContext {
  const { db, env, user, conversationId, state, userText, emit } = params;
  const ctx: AgentContext = {
    db,
    env,
    user,
    conversationId,
    state: { ...state },
    trace: [],
    usage: { input_tokens: 0, output_tokens: 0 },
    allowPlaceOrder: Boolean(state.pending_confirmation_id) && isAffirmative(userText),
    newAllergens: params.newAllergens ?? [],
    newDietRestriction: Boolean(params.newDietRestriction),
    removedUnsafeItems: params.removedUnsafeItems ?? [],
    planner: 'local',
    order: null,
    emit,
    callTool: async (name: string, args: Record<string, unknown> = {}) => {
      const id = `call_${ctx.trace.length + 1}`;
      const toolArgs = args ?? {};
      await emit({ type: 'tool_call', id, name, arguments: toolArgs });
      const started = Date.now();
      let result: ToolResult;
      if (name === 'place_order' && !ctx.allowPlaceOrder) {
        result = fail(
          'CONFIRMATION_REQUIRED',
          'place_order was blocked by the Genie guardrail: it can only run on a later user turn after preview_order, when the user has explicitly said yes.',
        );
      } else {
        result = await executeTool(db, env, user, name, toolArgs);
      }
      const duration = Date.now() - started;
      ctx.trace.push({ id, name, arguments: toolArgs, ok: result.ok, duration_ms: duration, result });
      await emit({ type: 'tool_result', id, name, ok: result.ok, duration_ms: duration, result });
      if (result.ok && result.cart && typeof result.cart === 'object') {
        await emit({ type: 'cart', cart: result.cart as Record<string, unknown> });
      }
      if (result.ok && result.order && typeof result.order === 'object') {
        ctx.order = result.order as Record<string, unknown>;
        await emit({ type: 'order', order: ctx.order });
      }
      return result;
    },
  };
  return ctx;
}

/** Rebuild pending-confirmation state from the tool trace, in order. */
export function applyTraceToState(state: ConversationState, trace: ToolTrace[]): ConversationState {
  const next = { ...state };
  for (const t of trace) {
    if (!t.ok) continue;
    if (t.name === 'clear_cart' || t.name === 'add_to_cart') {
      next.pending_confirmation_id = null;
      next.pending_total = null;
      next.pending_requires_extra = false;
    } else if (t.name === 'preview_order') {
      next.pending_confirmation_id = String(t.result.confirmation_id ?? '');
      next.pending_total = Number(t.result.total ?? 0);
      next.pending_requires_extra = Boolean(t.result.requires_extra_confirmation);
      next.offered_usual = false;
    } else if (t.name === 'place_order') {
      next.pending_confirmation_id = null;
      next.pending_total = null;
      next.pending_requires_extra = false;
    }
  }
  return next;
}
