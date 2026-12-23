import type { D1Database, Env } from '../env';
import { allRows, firstRow, nowMs, parseAllergens, randomId, type User } from '../db';
import { cartSummary, invalidateConfirmationsForUser, removeUnsafeCartItems } from '../commerce';
import type { Allergen, Diet } from '../../shared/core';
import type { AgentContext, AgentEvent, ConversationState, RemovedUnsafeItem, ToolTrace } from './context';
import { applyTraceToState, createAgentContext } from './context';
import { runLocalPlanner } from './local';
import { extractAllergens, isAffirmative, parseRequest } from './parse';
import { LlmError, resolveLlmConfig, runLlmPlanner } from './llm';

export class ChatError extends Error {
  status: number;
  code: string;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface ConversationRow {
  id: string;
  user_id: string;
  title: string;
  state_json: string;
  created_at: number;
  updated_at: number;
}

export interface StoredMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  trace: ToolTrace[];
  meta: Record<string, unknown>;
  created_at: number;
}

function parseState(raw: unknown): ConversationState {
  try {
    const parsed = JSON.parse(String(raw ?? '{}'));
    return parsed && typeof parsed === 'object' ? (parsed as ConversationState) : {};
  } catch {
    return {};
  }
}

function rowToMessage(row: Record<string, unknown>): StoredMessage {
  let trace: ToolTrace[] = [];
  let meta: Record<string, unknown> = {};
  try { trace = JSON.parse(String(row.trace_json ?? '[]')) as ToolTrace[]; } catch { trace = []; }
  try { meta = JSON.parse(String(row.meta_json ?? '{}')) as Record<string, unknown>; } catch { meta = {}; }
  return {
    id: String(row.id),
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: String(row.content ?? ''),
    trace: Array.isArray(trace) ? trace : [],
    meta,
    created_at: Number(row.created_at),
  };
}

export async function getConversation(db: D1Database, userId: string, conversationId: string): Promise<ConversationRow | null> {
  return firstRow<ConversationRow>(db, `SELECT * FROM conversations WHERE id = ? AND user_id = ?`, conversationId, userId);
}

export async function listConversations(db: D1Database, userId: string) {
  const rows = await allRows<ConversationRow>(
    db, `SELECT id, user_id, title, state_json, created_at, updated_at FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 30`, userId,
  );
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    created_at: new Date(Number(r.created_at)).toISOString(),
    updated_at: new Date(Number(r.updated_at)).toISOString(),
  }));
}

export async function getConversationMessages(db: D1Database, userId: string, conversationId: string): Promise<StoredMessage[] | null> {
  const conv = await getConversation(db, userId, conversationId);
  if (!conv) return null;
  const rows = await allRows<Record<string, unknown>>(
    db, `SELECT * FROM messages WHERE conversation_id = ? AND user_id = ? ORDER BY created_at, id`, conversationId, userId,
  );
  return rows.map(rowToMessage);
}

export async function deleteConversation(db: D1Database, userId: string, conversationId: string): Promise<boolean> {
  const conv = await getConversation(db, userId, conversationId);
  if (!conv) return false;
  await db.batch([
    db.prepare(`DELETE FROM messages WHERE conversation_id = ? AND user_id = ?`).bind(conversationId, userId),
    db.prepare(`DELETE FROM conversations WHERE id = ? AND user_id = ?`).bind(conversationId, userId),
  ]);
  return true;
}

function titleFrom(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 46 ? `${clean.slice(0, 45)}…` : clean || 'New chat';
}

function chunkText(text: string): string[] {
  const chunks: string[] = [];
  const pieces = text.split(/(\s+)/);
  let current = '';
  for (const piece of pieces) {
    current += piece;
    if (current.length >= 26 && /\s$/.test(current)) {
      chunks.push(current);
      current = '';
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export interface AgentTurnResult {
  conversation_id: string;
  message_id: string;
  user_message_id: string;
  text: string;
  trace: ToolTrace[];
  cart: Awaited<ReturnType<typeof cartSummary>>;
  pending_confirmation: { confirmation_id: string; total: number; requires_extra_confirmation: boolean } | null;
  order: Record<string, unknown> | null;
  planner: 'llm' | 'local';
  usage: { input_tokens: number; output_tokens: number };
}

export async function runAgentTurn(params: {
  db: D1Database;
  env: Env | undefined;
  user: User;
  conversationId?: string | null;
  userText: string;
  emit: (event: AgentEvent) => Promise<void> | void;
}): Promise<AgentTurnResult> {
  const { db, env, user, emit } = params;
  const userText = params.userText.trim();
  if (!userText) throw new ChatError('EMPTY_MESSAGE', 'Message cannot be empty.', 400);
  if (userText.length > 3000) throw new ChatError('MESSAGE_TOO_LONG', 'Message must be 3000 characters or fewer.', 400);

  let conversation: ConversationRow | null = null;
  if (params.conversationId) {
    conversation = await getConversation(db, user.id, params.conversationId);
    if (!conversation) throw new ChatError('CONVERSATION_NOT_FOUND', 'Conversation not found.', 404);
  }
  const now = nowMs();
  if (!conversation) {
    conversation = {
      id: randomId('conv'),
      user_id: user.id,
      title: titleFrom(userText),
      state_json: '{}',
      created_at: now,
      updated_at: now,
    };
    await db
      .prepare(`INSERT INTO conversations (id, user_id, title, state_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(conversation.id, conversation.user_id, conversation.title, conversation.state_json, now, now)
      .run();
  }

  const priorRows = await allRows<Record<string, unknown>>(
    db, `SELECT * FROM messages WHERE conversation_id = ? AND user_id = ? ORDER BY created_at DESC, id DESC LIMIT 12`, conversation.id, user.id,
  );
  const history = priorRows
    .reverse()
    .map(rowToMessage)
    .map((m) => ({ role: m.role, content: m.content }));

  const userMessageId = randomId('msg');
  await db
    .prepare(`INSERT INTO messages (id, conversation_id, user_id, role, content, trace_json, meta_json, created_at) VALUES (?, ?, ?, 'user', ?, NULL, NULL, ?)`)
    .bind(userMessageId, conversation.id, user.id, userText, now)
    .run();

  const initialState = parseState(conversation.state_json);

  // Allergies and diet rules the user states in chat stay in force for this whole
  // conversation, even when the saved profile has no allergens. The effective user is
  // passed to every tool, so add_to_cart, preview_order and place_order all enforce them.
  const priorChatAllergens = parseAllergens(initialState.chat_allergens ?? []);
  const turnAllergens = extractAllergens(userText);
  const newAllergens = turnAllergens.filter(
    (a) => !user.allergens.includes(a) && !priorChatAllergens.includes(a),
  );
  const chatAllergens = [...new Set<Allergen>([...priorChatAllergens, ...turnAllergens])].sort();
  const allAllergens = [...new Set<Allergen>([...user.allergens, ...chatAllergens])].sort();

  const dietRank: Record<Diet, number> = { nonveg: 0, egg: 1, veg: 2, jain: 3 };
  const parsedTurn = parseRequest(userText, false);
  const priorChatDiet = initialState.chat_diet ?? null;
  const priorEffectiveDiet: Diet = priorChatDiet && dietRank[priorChatDiet] > dietRank[user.diet] ? priorChatDiet : user.diet;
  let nextChatDiet: Diet | null = priorChatDiet;
  if (parsedTurn.jainOverride) nextChatDiet = 'jain';
  else if (parsedTurn.vegetarianOverride) {
    nextChatDiet = priorChatDiet === 'jain' || user.diet === 'jain' ? 'jain' : 'veg';
  }
  const effectiveDiet: Diet = nextChatDiet && dietRank[nextChatDiet] > dietRank[user.diet] ? nextChatDiet : user.diet;
  const newDietRestriction = dietRank[effectiveDiet] > dietRank[priorEffectiveDiet];

  const effectiveUser: User = { ...user, allergens: allAllergens, diet: effectiveDiet };
  const resolvedState: ConversationState = {
    ...initialState,
    chat_allergens: chatAllergens,
    ...(nextChatDiet ? { chat_diet: nextChatDiet } : {}),
  };
  let removedUnsafeItems: RemovedUnsafeItem[] = [];
  const hasNewRestriction = newAllergens.length > 0 || newDietRestriction;
  if (hasNewRestriction) {
    // A new restriction cancels any pending preview, then removes unsafe cart items.
    resolvedState.pending_confirmation_id = null;
    resolvedState.pending_total = null;
    resolvedState.pending_requires_extra = false;
    resolvedState.offered_usual = false;
    await invalidateConfirmationsForUser(db, user.id);
    const cleanup = await removeUnsafeCartItems(db, effectiveUser);
    removedUnsafeItems = cleanup.removed;
  }

  const ctx: AgentContext = createAgentContext({
    db,
    env,
    user: effectiveUser,
    conversationId: conversation.id,
    state: resolvedState,
    userText,
    newAllergens,
    newDietRestriction,
    removedUnsafeItems,
    emit,
  });

  const llmConfig = resolveLlmConfig(env);
  let finalText = '';
  let planner: 'llm' | 'local' = 'local';

  if (llmConfig) {
    ctx.planner = 'llm';
    try {
      finalText = await runLlmPlanner(ctx, userText, history, llmConfig);
      planner = 'llm';
    } catch (err) {
      if (err instanceof LlmError && err.partial) {
        await emit({ type: 'notice', message: 'The language model was interrupted after some tool calls. No further actions were taken.' });
        finalText = 'Sorry — the language model was interrupted after I started working on this. Please check the cart and send your request again.';
        planner = 'llm';
      } else {
        console.error('LLM planner failed, falling back to local planner:', err instanceof Error ? err.message : err);
        await emit({ type: 'notice', message: 'The external language model is unavailable, so I used the built-in safe planner for this reply.' });
        // No tools ran in the failed LLM attempt; reset state and run the deterministic planner.
        ctx.trace = [];
        ctx.planner = 'local';
        ctx.state = { ...resolvedState };
        ctx.allowPlaceOrder = Boolean(resolvedState.pending_confirmation_id) && isAffirmative(userText);
        finalText = await runLocalPlanner(ctx, userText);
        planner = 'local';
      }
    }
  } else {
    finalText = await runLocalPlanner(ctx, userText);
  }

  const nextState = applyTraceToState(ctx.state, ctx.trace);
  // If the assistant offered a usual, keep it only when the planner says so.
  nextState.offered_usual = Boolean(ctx.state.offered_usual) && !ctx.trace.some((t) => t.ok && ['clear_cart', 'add_to_cart', 'preview_order', 'place_order'].includes(t.name));

  for (const chunk of chunkText(finalText)) {
    await emit({ type: 'delta', text: chunk });
  }

  const order = ctx.order;
  const pending = nextState.pending_confirmation_id
    ? {
        confirmation_id: String(nextState.pending_confirmation_id),
        total: Number(nextState.pending_total ?? 0),
        requires_extra_confirmation: Boolean(nextState.pending_requires_extra),
      }
    : null;
  const cart = await cartSummary(db, user);
  const messageId = randomId('msg');
  const finished = nowMs();
  const meta = {
    planner,
    order,
    pending_confirmation: pending,
    usage: ctx.usage,
  };
  await db.batch([
    db.prepare(
      `INSERT INTO messages (id, conversation_id, user_id, role, content, trace_json, meta_json, created_at) VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?)`,
    ).bind(messageId, conversation.id, user.id, finalText, JSON.stringify(ctx.trace), JSON.stringify(meta), finished),
    db.prepare(`UPDATE conversations SET state_json = ?, title = ?, updated_at = ? WHERE id = ? AND user_id = ?`).bind(
      JSON.stringify(nextState), conversation.title === 'New chat' ? titleFrom(userText) : conversation.title, finished, conversation.id, user.id,
    ),
  ]);

  return {
    conversation_id: conversation.id,
    message_id: messageId,
    user_message_id: userMessageId,
    text: finalText,
    trace: ctx.trace,
    cart,
    pending_confirmation: pending,
    order,
    planner,
    usage: ctx.usage,
  };
}
