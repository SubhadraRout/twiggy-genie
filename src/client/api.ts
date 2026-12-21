export interface UserProfile {
  id: string;
  email: string;
  name: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: 'veg' | 'jain' | 'egg' | 'nonveg';
  allergens: string[];
  budget: number;
  is_eval: boolean;
}

export interface CartItem {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  eta_minutes?: number;
}

export interface CartSummary {
  empty: boolean;
  cart_id: string | null;
  restaurant: { id: string; name: string; city: string; cuisine: string; rating: number; is_open: boolean; open_hours?: string } | null;
  items: CartItem[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  tax: number;
  total: number;
  currency: string;
  budget: number;
  over_budget: boolean;
  high_value_threshold: number;
  requires_extra_confirmation: boolean;
  can_order: boolean;
  city_ok?: boolean;
  delivery_estimate_minutes?: number;
}

export interface OrderItem {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  veg_type: string;
  allergens: string[];
  spice_level: number;
}

export interface OrderHistoryEvent {
  status: string;
  at: string;
  note: string;
}

export interface Order {
  id: string;
  restaurant: { id: string; name: string };
  status: string;
  item_count: number;
  items: OrderItem[];
  subtotal: number;
  delivery_fee: number;
  tax: number;
  total: number;
  address: string;
  eta_minutes: number;
  placed_at: string;
  updated_at: string;
  estimated_delivery_at: string;
  can_cancel: boolean;
  is_active: boolean;
  next_update_in_seconds: number | null;
  status_history: OrderHistoryEvent[];
}

export interface ToolTraceItem {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  ok?: boolean;
  duration_ms?: number;
  result?: Record<string, any>;
  pending?: boolean;
}

export interface PendingConfirmation {
  confirmation_id: string;
  total: number;
  requires_extra_confirmation: boolean;
}

export interface MessageMeta {
  planner?: string;
  order?: Order | null;
  pending_confirmation?: PendingConfirmation | null;
  usage?: { input_tokens: number; output_tokens: number };
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  trace: ToolTraceItem[];
  meta: MessageMeta;
  created_at: number;
  streaming?: boolean;
  notice?: string;
  liveOrder?: Order;
  liveLabel?: string;
}

export interface Conversation {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface HealthInfo {
  planner: 'llm' | 'local';
  llm_model: string | null;
  restaurants: number;
  dishes: number;
}

export class ApiError extends Error {
  code: string;
  status: number;
  constructor(message: string, code = 'ERROR', status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const TOKEN_KEY = 'twiggy_genie_token';

export function getToken(): string | null {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}
export function setToken(token: string): void {
  try { localStorage.setItem(TOKEN_KEY, token); } catch { /* ignore */ }
}
export function clearToken(): void {
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}

export async function api<T = any>(path: string, options: { method?: string; body?: unknown; token?: string | null; signal?: AbortSignal } = {}): Promise<T> {
  const token = options.token === undefined ? getToken() : options.token;
  const res = await fetch(path, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const message = data?.error?.message || data?.message || `Request failed (${res.status})`;
    throw new ApiError(message, data?.error?.code ?? 'HTTP_ERROR', res.status);
  }
  return data as T;
}

/** Parse a fetch-based SSE response (needed because EventSource cannot send Authorization headers). */
export async function streamSSE(
  path: string,
  options: { method?: string; body?: unknown; token?: string | null; signal?: AbortSignal },
  onEvent: (event: { type: string; [key: string]: any }) => void | Promise<void>,
): Promise<void> {
  const token = options.token === undefined ? getToken() : options.token;
  const res = await fetch(path, {
    method: options.method ?? 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    let msg = `Stream failed (${res.status})`;
    try { msg = JSON.parse(text)?.error?.message || msg; } catch { /* ignore */ }
    throw new ApiError(msg, 'STREAM_ERROR', res.status);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const lines = block.split('\n');
      const dataLines = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
      if (!dataLines.length) continue;
      const eventName = lines.find((l) => l.startsWith('event:'))?.slice(6).trim();
      try {
        const payload = JSON.parse(dataLines.join('\n'));
        if (!payload.type && eventName) payload.type = eventName;
        await onEvent(payload);
      } catch (err) {
        if (err instanceof SyntaxError) continue;
        throw err;
      }
    }
  }
}

export const DIET_LABELS: Record<string, string> = {
  veg: 'Vegetarian',
  jain: 'Jain',
  egg: 'Eggetarian',
  nonveg: 'Non-vegetarian',
};
export const DIET_OPTIONS = [
  { value: 'veg', label: 'Vegetarian' },
  { value: 'jain', label: 'Jain' },
  { value: 'egg', label: 'Eggetarian' },
  { value: 'nonveg', label: 'Non-vegetarian' },
];
export const ALLERGEN_OPTIONS = [
  { value: 'peanut', label: 'Peanut' },
  { value: 'tree_nut', label: 'Tree nuts' },
  { value: 'dairy', label: 'Dairy' },
  { value: 'gluten', label: 'Gluten' },
  { value: 'soy', label: 'Soy' },
  { value: 'egg', label: 'Egg' },
  { value: 'shellfish', label: 'Shellfish' },
];
export const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
export const STATUS_STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
export const STATUS_LABELS: Record<string, string> = {
  PLACED: 'Placed',
  ACCEPTED: 'Accepted',
  PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};
export const STATUS_NOTES: Record<string, string> = {
  PLACED: 'Order placed. Waiting for the restaurant to accept.',
  ACCEPTED: 'The restaurant accepted your order.',
  PREPARING: 'The kitchen is preparing your food.',
  OUT_FOR_DELIVERY: 'Your rider picked it up and is on the way.',
  DELIVERED: 'Delivered. Enjoy your meal!',
  CANCELLED: 'This order was cancelled.',
};

export function rupees(amount: number): string {
  return `₹${Math.round(amount).toLocaleString('en-IN')}`;
}

export function dietEmoji(diet: string): string {
  return diet === 'veg' ? '🟢' : diet === 'jain' ? '🟠' : diet === 'egg' ? '🟡' : '🔴';
}
