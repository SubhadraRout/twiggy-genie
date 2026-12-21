import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  ALLERGEN_OPTIONS,
  ApiError,
  CITIES,
  DIET_LABELS,
  STATUS_LABELS,
  STATUS_NOTES,
  api,
  clearToken,
  getToken,
  rupees,
  setToken,
  streamSSE,
  type CartSummary,
  type ChatMessage,
  type Conversation,
  type HealthInfo,
  type Order,
  type ToolTraceItem,
  type UserProfile,
} from './api';
import {
  AuthScreen,
  CartPanel,
  Logo,
  OrderTracker,
  PlannerBadge,
  ProfileModal,
  RichText,
  ToolTraceView,
  icon,
} from './components';

function upsertOrder(list: Order[], order: Order): Order[] {
  const idx = list.findIndex((o) => o.id === order.id);
  if (idx === -1) return [order, ...list];
  const copy = [...list];
  copy[idx] = order;
  return copy;
}

function greeting(): string {
  const h = new Date().getHours();
  if (h < 5) return 'Late-night craving?';
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function dietTone(diet: string): string {
  return diet === 'veg' ? 'veg' : diet === 'jain' ? 'jain' : diet === 'egg' ? 'egg' : 'nonveg';
}

export default function App() {
  const [token, setTokenState] = useState<string | null>(() => getToken());
  const [booting, setBooting] = useState(true);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const conversationIdRef = useRef<string | null>(null);
  useEffect(() => { conversationIdRef.current = conversationId; }, [conversationId]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [usual, setUsual] = useState<{ restaurant_name: string; items: Array<{ name: string }> } | null>(null);
  const [cart, setCart] = useState<CartSummary | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [mobilePanel, setMobilePanel] = useState<'chats' | 'cart' | null>(null);
  const [toast, setToast] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [busyDish, setBusyDish] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const orderStreamsRef = useRef<Set<string>>(new Set());
  const orderAbortRef = useRef<Map<string, AbortController>>(new Map());
  const orderConvRef = useRef<Map<string, string>>(new Map());
  const sendingRef = useRef(false);
  const userRef = useRef<UserProfile | null>(null);
  useEffect(() => { userRef.current = user; }, [user]);
  const ordersRef = useRef<Order[]>([]);
  useEffect(() => { ordersRef.current = orders; }, [orders]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(t);
  }, [toast]);

  const showToast = useCallback((kind: 'info' | 'error', text: string) => setToast({ kind, text }), []);

  const refreshConversations = useCallback(async () => {
    try {
      const res = await api('/api/conversations');
      setConversations(res.conversations ?? []);
    } catch { /* sidebar refresh is best-effort */ }
  }, []);

  const refreshCart = useCallback(async () => {
    try {
      const res = await api('/api/cart');
      setCart(res.cart ?? res);
    } catch { /* ignore */ }
  }, []);

  const startOrderStream = useCallback((orderId: string) => {
    if (!userRef.current || orderStreamsRef.current.has(orderId)) return;
    orderStreamsRef.current.add(orderId);
    const controller = new AbortController();
    orderAbortRef.current.set(orderId, controller);
    streamSSE(`/api/orders/${orderId}/stream`, { method: 'GET', signal: controller.signal }, (ev) => {
      if (ev.type !== 'status' || !ev.order) return;
      const order = ev.order as Order;
      setOrders((prev) => upsertOrder(prev, order));
      const conv = orderConvRef.current.get(order.id);
      if (conv && conversationIdRef.current === conv) {
        setMessages((prev) => {
          const idx = prev.findIndex((m) => m.liveOrder?.id === order.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = { ...copy[idx], liveOrder: order, content: STATUS_NOTES[order.status] ?? '', liveLabel: STATUS_LABELS[order.status] };
            return copy;
          }
          return [...prev, {
            id: `live_${order.id}`,
            role: 'assistant',
            content: STATUS_NOTES[order.status] ?? '',
            trace: [],
            meta: {},
            created_at: Date.now(),
            liveOrder: order,
            liveLabel: STATUS_LABELS[order.status],
          }];
        });
      }
    }).catch(() => { /* aborted or network lost; polling will resume if still active */ }).finally(() => {
      orderStreamsRef.current.delete(orderId);
      orderAbortRef.current.delete(orderId);
      if (!controller.signal.aborted) setTimeout(() => { refreshOrdersRef.current?.(); }, 1200);
    });
  }, []);

  const refreshOrders = useCallback(async () => {
    try {
      const res = await api('/api/orders?limit=10');
      const list = (res.orders ?? []) as Order[];
      setOrders(list);
      for (const o of list) {
        if (o.is_active) startOrderStream(o.id);
      }
    } catch { /* ignore */ }
  }, [startOrderStream]);
  const refreshOrdersRef = useRef<(() => void) | null>(null);
  useEffect(() => { refreshOrdersRef.current = refreshOrders; }, [refreshOrders]);

  // Boot when a token is present.
  useEffect(() => {
    if (!token) { setBooting(false); return; }
    let cancelled = false;
    setBooting(true);
    (async () => {
      try {
        const [me, h] = await Promise.all([api('/api/me'), api('/api/health', { token: null })]);
        if (cancelled) return;
        setUser(me.user);
        setHealth({ planner: h.planner, llm_model: h.llm_model, restaurants: h.restaurants, dishes: h.dishes });
        await Promise.all([refreshConversations(), refreshCart(), refreshOrders()]);
        try {
          const u = await api('/api/me/usual');
          if (!cancelled) setUsual(u.usual);
        } catch { /* ignore */ }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          clearToken();
          setTokenState(null);
        } else {
          showToast('error', err instanceof Error ? err.message : 'Could not load your account.');
        }
      } finally {
        if (!cancelled) setBooting(false);
      }
    })();
    return () => { cancelled = true; };
  }, [token, refreshConversations, refreshCart, refreshOrders, showToast]);

  // Light polling for order cards that are not yet on a live stream (for example after reload).
  useEffect(() => {
    if (!user) return;
    const t = setInterval(() => { refreshOrders(); }, 6000);
    return () => clearInterval(t);
  }, [user, refreshOrders]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: sending ? 'auto' : 'smooth', block: 'end' });
  }, [messages, sending]);

  // Abort order streams on logout/unmount.
  useEffect(() => {
    return () => {
      for (const c of orderAbortRef.current.values()) c.abort();
      orderAbortRef.current.clear();
      orderStreamsRef.current.clear();
    };
  }, []);

  function logout() {
    for (const c of orderAbortRef.current.values()) c.abort();
    orderAbortRef.current.clear();
    orderStreamsRef.current.clear();
    clearToken();
    setTokenState(null);
    setUser(null);
    setConversations([]);
    setConversationId(null);
    setMessages([]);
    setCart(null);
    setOrders([]);
    setUsual(null);
    setMobilePanel(null);
  }

  async function openConversation(id: string) {
    if (sendingRef.current) return;
    setMobilePanel(null);
    setLoadingConversation(true);
    try {
      const res = await api(`/api/conversations/${id}`);
      const loaded: ChatMessage[] = (res.messages ?? []).map((m: any) => {
        const meta = m.meta ?? {};
        if (meta.order?.id) orderConvRef.current.set(meta.order.id, id);
        return { id: m.id, role: m.role, content: m.content, trace: m.trace ?? [], meta, created_at: m.created_at };
      });
      setConversationId(id);
      const liveCards: ChatMessage[] = ordersRef.current
        .filter((o) => orderConvRef.current.get(o.id) === id && !loaded.some((m) => m.meta?.order?.id === o.id))
        .slice(0, 1)
        .map((o) => ({
          id: `live_${o.id}`, role: 'assistant', content: STATUS_NOTES[o.status] ?? '', trace: [], meta: {}, created_at: Date.now(), liveOrder: o, liveLabel: STATUS_LABELS[o.status],
        }));
      setMessages([...loaded, ...liveCards]);
      await refreshCart();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not open that chat.');
    } finally {
      setLoadingConversation(false);
    }
  }

  function newChat() {
    if (sendingRef.current) return;
    setConversationId(null);
    setMessages([]);
    setMobilePanel(null);
    setTimeout(() => textareaRef.current?.focus(), 50);
  }

  async function sendMessage(prefilled?: string) {
    const text = (prefilled ?? input).trim();
    if (!text || sendingRef.current || !user) return;
    if (text.length > 3000) { showToast('error', 'Please keep messages under 3,000 characters.'); return; }
    sendingRef.current = true;
    setSending(true);
    setInput('');
    setMobilePanel(null);
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    const userMsgId = `tmp_u_${Date.now()}`;
    const assistantId = `tmp_a_${Date.now()}`;
    setMessages((prev) => [
      ...prev,
      { id: userMsgId, role: 'user', content: text, trace: [], meta: {}, created_at: Date.now() },
      { id: assistantId, role: 'assistant', content: '', trace: [], meta: {}, created_at: Date.now(), streaming: true },
    ]);
    const activeConversation = conversationIdRef.current;
    try {
      await streamSSE('/api/chat', { body: { message: text, conversation_id: activeConversation } }, (ev) => {
        if (ev.type === 'tool_call') {
          setMessages((prev) => prev.map((m) => m.id === assistantId ? {
            ...m,
            trace: [...m.trace, { id: ev.id, name: ev.name, arguments: ev.arguments ?? {}, pending: true } as ToolTraceItem],
          } : m));
        } else if (ev.type === 'tool_result') {
          setMessages((prev) => prev.map((m) => m.id === assistantId ? {
            ...m,
            trace: m.trace.map((t) => t.id === ev.id ? { ...t, ok: ev.ok, duration_ms: ev.duration_ms, result: ev.result, pending: false } : t),
          } : m));
          if (ev.result?.cart) setCart(ev.result.cart as CartSummary);
        } else if (ev.type === 'cart') {
          setCart(ev.cart as CartSummary);
        } else if (ev.type === 'notice') {
          setMessages((prev) => prev.map((m) => m.id === assistantId ? { ...m, notice: String(ev.message ?? '') } : m));
        } else if (ev.type === 'delta') {
          setMessages((prev) => prev.map((m) => m.id === assistantId ? { ...m, content: m.content + String(ev.text ?? '') } : m));
        } else if (ev.type === 'done') {
          const order = (ev.order ?? null) as Order | null;
          const convId = String(ev.conversation_id ?? activeConversation ?? '');
          if (order && convId) {
            orderConvRef.current.set(order.id, convId);
            setOrders((prev) => upsertOrder(prev, order));
            startOrderStream(order.id);
          }
          setMessages((prev) => {
            const next = prev.map((m) => m.id === assistantId ? {
              ...m,
              id: String(ev.message_id ?? assistantId),
              content: String(ev.text ?? ''),
              trace: (ev.trace ?? []) as ToolTraceItem[],
              meta: {
                planner: ev.planner,
                order,
                pending_confirmation: ev.pending_confirmation ?? null,
                usage: ev.usage,
              },
              streaming: false,
            } : m);
            // Put a live tracking card straight into the chat. The order SSE stream updates it in place.
            if (order && !next.some((m) => m.liveOrder?.id === order.id)) {
              next.push({
                id: `live_${order.id}`,
                role: 'assistant',
                content: STATUS_NOTES[order.status] ?? '',
                trace: [],
                meta: {},
                created_at: Date.now() + 1,
                liveOrder: order,
                liveLabel: STATUS_LABELS[order.status],
              });
            }
            return next;
          });
          if (convId && convId !== conversationIdRef.current) {
            conversationIdRef.current = convId;
            setConversationId(convId);
          }
          if (ev.cart) setCart(ev.cart as CartSummary);
          refreshConversations();
        } else if (ev.type === 'error') {
          setMessages((prev) => prev.map((m) => m.id === assistantId ? {
            ...m,
            content: String(ev.message ?? 'Genie could not complete that request. Please try again.'),
            streaming: false,
          } : m));
        }
      });
    } catch (err) {
      const message = err instanceof Error && err.name !== 'AbortError'
        ? err.message
        : 'The connection was interrupted. Please try again.';
      if (err instanceof ApiError && err.status === 401) {
        logout();
        return;
      }
      setMessages((prev) => prev.map((m) => m.id === assistantId ? { ...m, content: message, streaming: false } : m));
    } finally {
      sendingRef.current = false;
      setSending(false);
      setTimeout(() => {
        refreshConversations();
        refreshCart();
        refreshOrders();
        textareaRef.current?.focus();
      }, 150);
    }
  }

  async function updateQty(dishId: string, qty: number) {
    setBusyDish(dishId);
    try {
      const res = await api(`/api/cart/items/${encodeURIComponent(dishId)}`, { method: 'PATCH', body: { quantity: qty } });
      setCart(res.cart ?? res);
      showToast('info', 'Cart updated. Ask Genie to preview again before ordering.');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not update the cart.');
    } finally { setBusyDish(null); }
  }
  async function removeItem(dishId: string) {
    setBusyDish(dishId);
    try {
      const res = await api(`/api/cart/items/${encodeURIComponent(dishId)}`, { method: 'DELETE' });
      setCart(res.cart ?? res);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not remove that item.');
    } finally { setBusyDish(null); }
  }
  async function clearCart() {
    try {
      const res = await api('/api/cart', { method: 'DELETE' });
      setCart(res.cart ?? res);
      showToast('info', 'Cart cleared.');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not clear the cart.');
    }
  }
  async function cancelOrder(id: string) {
    setCancelling(id);
    try {
      const res = await api(`/api/orders/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} });
      const order = res.order as Order;
      setOrders((prev) => upsertOrder(prev, order));
      setMessages((prev) => prev.map((m) => m.liveOrder?.id === order.id ? { ...m, liveOrder: order, content: STATUS_NOTES.CANCELLED ?? '' } : m));
      showToast('info', `Order ${id} cancelled.`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not cancel this order.');
    } finally { setCancelling(null); }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  }
  function autoGrow(el: HTMLTextAreaElement) {
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }

  const suggestions = useMemo(() => {
    if (!user) return [];
    const list = [
      { emoji: '🌶️', title: 'Spicy & quick', sub: 'under ₹300 · within 30 min', text: 'order something spicy under 300 that arrives in 30 minutes' },
      { emoji: '🥗', title: 'Light Jain lunch', sub: 'gentle, pure veg, Jain-friendly', text: 'get me a light jain lunch' },
    ];
    if (user.diet === 'nonveg') list.push({ emoji: '🍗', title: 'Biryani for two', sub: 'dinner sorted for two people', text: 'chicken biryani for two' });
    else if (user.allergens.includes('dairy')) list.push({ emoji: '🍛', title: 'Dairy-free dinner', sub: 'vegetarian · under ₹350', text: 'a vegetarian dinner without dairy under 350' });
    else list.push({ emoji: '🍛', title: 'Paneer biryani for two', sub: 'a proper dinner for two', text: 'paneer biryani for two' });
    if (usual) list.push({ emoji: '🔁', title: 'Your usual', sub: `from ${usual.restaurant_name}`, text: 'order my usual' });
    else list.push({ emoji: '🍮', title: 'Something sweet', sub: 'dessert under ₹150', text: 'a dessert under 150' });
    return list;
  }, [user, usual]);

  if (!token) {
    return <AuthScreen onAuthed={(t) => { setToken(t); setTokenState(t); }} />;
  }

  if (booting || !user) {
    return (
      <div className="boot-screen">
        <Logo />
        <div className="boot-loader"><span /><span /><span /></div>
        <p>Warming up the kitchen…</p>
      </div>
    );
  }

  const activeConversation = conversations.find((c) => c.id === conversationId);
  const lastMessageIndex = messages.length - 1;
  const activeOrders = orders.filter((o) => o.is_active);
  const recentOrders = orders.slice(0, 5);
  const initials = user.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase() || 'T';

  return (
    <div className="app-bg">
      <div className="mobile-topbar">
        <button type="button" className="mobile-icon-btn" onClick={() => setMobilePanel(mobilePanel === 'chats' ? null : 'chats')} aria-label="Open chats">{icon('menu', 22)}</button>
        <Logo />
        <button type="button" className="mobile-icon-btn cart-btn" onClick={() => setMobilePanel(mobilePanel === 'cart' ? null : 'cart')} aria-label="Open cart">
          {icon('bag', 21)}
          {cart && !cart.empty && <span className="mobile-cart-count">{cart.item_count}</span>}
        </button>
      </div>

      {mobilePanel && <div className="mobile-scrim" onClick={() => setMobilePanel(null)} />}

      <div className="app-shell">
        <aside className={`sidebar ${mobilePanel === 'chats' ? 'mobile-open' : ''}`}>
          <div className="sidebar-top">
            <div className="sidebar-brand-row">
              <Logo light />
              <button type="button" className="sidebar-close mobile-only" onClick={() => setMobilePanel(null)} aria-label="Close chats">{icon('close', 20)}</button>
            </div>
            <button type="button" className="new-chat-btn" onClick={newChat} disabled={sending}>
              <span className="new-chat-plus">{icon('plus', 16)}</span> New chat
            </button>
          </div>

          <div className="sidebar-scroll">
            <div className="sidebar-label">Recent chats</div>
            {conversations.length === 0 ? (
              <div className="sidebar-empty">Your conversations will show up here.</div>
            ) : (
              <nav className="conversation-list" aria-label="Conversations">
                {conversations.map((c) => (
                  <button type="button" key={c.id} className={`conversation-item ${c.id === conversationId ? 'active' : ''}`} onClick={() => openConversation(c.id)} disabled={sending}>
                    <span className="conv-icon">{icon('spark', 15)}</span>
                    <span className="conv-text"><strong>{c.title}</strong><small>{relativeTime(c.updated_at)}</small></span>
                  </button>
                ))}
              </nav>
            )}
          </div>

          <div className="sidebar-profile">
            <div className="profile-avatar">{initials}</div>
            <div className="profile-info">
              <strong>{user.name}</strong>
              <span>{({ veg: 'Veg', jain: 'Jain', egg: 'Eggetarian', nonveg: 'Non-veg' } as Record<string, string>)[user.diet] ?? user.diet} · {user.city}</span>
            </div>
            <button type="button" className="sidebar-icon-btn" onClick={() => setProfileOpen(true)} aria-label="Edit profile" title="Edit profile & guardrails">{icon('edit', 17)}</button>
            <button type="button" className="sidebar-icon-btn" onClick={logout} aria-label="Log out" title="Log out">{icon('logout', 17)}</button>
          </div>
        </aside>

        <main className="chat-panel">
          <header className="chat-header">
            <div className="chat-header-left">
              <div className="chat-title-block">
                <h2>{activeConversation?.title || 'Ask Genie anything food.'}</h2>
                <div className="chat-subline">
                  <span className="online-dot" /> Genie is online <span className="dot-sep">·</span> {user.city} <span className="dot-sep">·</span> {rupees(user.budget)} default budget
                </div>
              </div>
            </div>
            <div className="chat-header-right">
              <PlannerBadge health={health} />
              <button type="button" className="profile-chip" onClick={() => setProfileOpen(true)} title="Edit profile">
                <span className={`diet-dot diet-${dietTone(user.diet)}`} />
                {DIET_LABELS[user.diet] ?? user.diet}
                {user.allergens.length > 0 && <span className="profile-chip-alert">no {user.allergens.map((a) => a.replace('_', ' ')).join(', ')}</span>}
              </button>
            </div>
          </header>

          <div className="chat-scroll" ref={chatScrollRef}>
            {loadingConversation ? (
              <div className="chat-loading"><div className="boot-loader"><span /><span /><span /></div><p>Loading your chat…</p></div>
            ) : messages.length === 0 ? (
              <div className="welcome">
                <div className="welcome-mark">{icon('spark', 24)}</div>
                <p className="eyebrow">{greeting()}, {user.name.split(' ')[0]}</p>
                <h1>What are we eating <em>today?</em></h1>
                <p className="welcome-sub">Say it the way you’d tell a friend. Genie finds a safe dish, checks the timing and shows you the bill before anything is ordered.</p>
                <div className="profile-strip">
                  <span className={`diet-pill diet-${dietTone(user.diet)}`}>{DIET_LABELS[user.diet] ?? user.diet}</span>
                  {user.allergens.length === 0 ? <span className="soft-pill">No allergens set</span> : user.allergens.map((a) => <span className="allergen-pill" key={a}>No {a.replace('_', ' ')}</span>)}
                  <span className="soft-pill">Budget {rupees(user.budget)}</span>
                  <span className="soft-pill">{user.address}</span>
                </div>
                <div className="suggestion-grid">
                  {suggestions.map((s) => (
                    <button type="button" key={s.title} className="suggestion-card" onClick={() => sendMessage(s.text)} disabled={sending}>
                      <span className="suggestion-emoji" aria-hidden="true">{s.emoji}</span>
                      <span className="suggestion-text"><strong>{s.title}</strong><small>{s.sub}</small></span>
                      <span className="suggestion-arrow">→</span>
                    </button>
                  ))}
                </div>
                <div className="welcome-foot">{icon('shield', 14)} Diet and allergens are enforced in code on every dish, every time.</div>
              </div>
            ) : (
              <div className="message-list">
                {messages.map((m, idx) => {
                  if (m.liveOrder) {
                    return (
                      <div className="msg-row assistant live-row" key={m.id}>
                        <div className="assistant-avatar live">{icon('clock', 16)}</div>
                        <div className="assistant-body">
                          <OrderTracker order={m.liveOrder} variant="chat" onCancel={cancelOrder} cancelling={cancelling} />
                        </div>
                      </div>
                    );
                  }
                  if (m.role === 'user') {
                    return (
                      <div className="msg-row user" key={m.id}>
                        <div className="bubble bubble-user"><RichText text={m.content} /></div>
                      </div>
                    );
                  }
                  const pending = m.meta?.pending_confirmation;
                  const isLast = idx === lastMessageIndex;
                  return (
                    <div className="msg-row assistant" key={m.id}>
                      <div className="assistant-avatar">{icon('spark', 16)}</div>
                      <div className="assistant-body">
                        <ToolTraceView trace={m.trace} streaming={m.streaming && !m.content} />
                        {m.notice && <div className="assistant-notice">{m.notice}</div>}
                        {m.content ? (
                          <div className="bubble bubble-assistant">
                            <RichText text={m.content} />
                            {m.streaming && <span className="stream-caret" aria-hidden="true" />}
                          </div>
                        ) : m.streaming ? (
                          <div className="thinking-row"><span className="thinking-dots"><i /><i /><i /></span><span>{m.trace.length ? 'Checking your options…' : 'Genie is thinking…'}</span></div>
                        ) : null}
                        {isLast && pending && !sending && (
                          <div className="quick-replies">
                            <button type="button" className="btn btn-primary btn-small" onClick={() => sendMessage(pending.requires_extra_confirmation ? 'yes, confirm' : 'yes')}>
                              {pending.requires_extra_confirmation ? `Yes, confirm ${rupees(pending.total)}` : 'Yes, place it'}
                            </button>
                            <button type="button" className="btn btn-ghost btn-small" onClick={() => sendMessage('no')}>Not yet</button>
                          </div>
                        )}
                        {isLast && pending && sending && (
                          <div className="pending-hint">Waiting for your yes · {rupees(pending.total)}</div>
                        )}
                      </div>
                    </div>
                  );
                })}
                <div ref={chatEndRef} />
              </div>
            )}
          </div>

          <div className="composer-wrap">
            <div className="composer">
              <textarea
                ref={textareaRef}
                value={input}
                onChange={(e) => { setInput(e.target.value); autoGrow(e.target); }}
                onKeyDown={onKeyDown}
                rows={1}
                maxLength={3000}
                placeholder={sending ? 'Genie is checking your options…' : 'Try “spicy under ₹300 that arrives in 30 minutes”'}
                aria-label="Message Genie"
                disabled={sending}
              />
              <button type="button" className="send-btn" onClick={() => sendMessage()} disabled={sending || !input.trim()} aria-label="Send message">
                {sending ? <span className="send-spinner" /> : icon('send', 19)}
              </button>
            </div>
            <div className="composer-hint">
              <span>Enter to send · Shift + Enter for a new line</span>
              <span className="composer-safe">{icon('shield', 12)} Previews first. Orders only after your yes.</span>
            </div>
          </div>
        </main>

        <aside className={`aside ${mobilePanel === 'cart' ? 'mobile-open' : ''}`}>
          <div className="aside-mobile-head mobile-only">
            <h3>Your order</h3>
            <button type="button" className="icon-btn" onClick={() => setMobilePanel(null)} aria-label="Close cart">{icon('close', 20)}</button>
          </div>
          <div className="aside-scroll">
            <CartPanel
              cart={cart}
              busyDish={busyDish}
              disabled={sending}
              onUpdateQty={updateQty}
              onRemove={removeItem}
              onClear={clearCart}
              onPreview={() => sendMessage('preview my order')}
            />
            {(recentOrders.length > 0 || activeOrders.length > 0) && (
              <div className="panel-card orders-card">
                <div className="panel-card-head">
                  <h3><span className="head-icon">{icon('receipt', 18)}</span> Orders</h3>
                  {activeOrders.length > 0 && <span className="live-count"><span className="live-dot" /> {activeOrders.length} live</span>}
                </div>
                <div className="orders-list">
                  {recentOrders.map((o) => <OrderTracker key={o.id} order={o} onCancel={cancelOrder} cancelling={cancelling} />)}
                </div>
              </div>
            )}
          </div>
        </aside>
      </div>

      {profileOpen && (
        <ProfileModal
          user={user}
          onClose={() => setProfileOpen(false)}
          onSaved={(u) => { setUser(u); setProfileOpen(false); showToast('info', 'Profile updated. Your new guardrails are active.'); refreshCart(); }}
        />
      )}

      {toast && (
        <div className={`toast toast-${toast.kind}`} role={toast.kind === 'error' ? 'alert' : 'status'}>
          <span>{toast.kind === 'error' ? '!' : '✓'}</span>
          <p>{toast.text}</p>
          <button type="button" onClick={() => setToast(null)} aria-label="Dismiss">{icon('close', 15)}</button>
        </div>
      )}
    </div>
  );
}
