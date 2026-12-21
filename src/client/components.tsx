import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import {
  ALLERGEN_OPTIONS,
  ApiError,
  CITIES,
  DIET_LABELS,
  DIET_OPTIONS,
  STATUS_LABELS,
  STATUS_NOTES,
  STATUS_STEPS,
  api,
  rupees,
  setToken,
  type CartSummary,
  type HealthInfo,
  type Order,
  type ToolTraceItem,
  type UserProfile,
} from './api';

export function Logo({ light = false }: { light?: boolean }) {
  return (
    <div className={`logo ${light ? 'logo-light' : ''}`} aria-label="Twiggy Genie">
      <span className="logo-mark" aria-hidden="true">
        <svg viewBox="0 0 32 32" width="26" height="26" fill="none">
          <path d="M16 5c5.5 0 10 3.2 10 7.2 0 1.5-.6 2.8-1.7 3.9.3 5-4.2 9.4-8.3 9.4s-8.6-4.4-8.3-9.4C6.6 15 6 13.7 6 12.2 6 8.2 10.5 5 16 5Z" fill="currentColor" />
          <path d="M11.5 13.2c1.6 1.1 3 1.6 4.5 1.6s2.9-.5 4.5-1.6" stroke="#173d2b" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="12.7" cy="17.7" r="1.15" fill="#173d2b" />
          <circle cx="19.3" cy="17.7" r="1.15" fill="#173d2b" />
        </svg>
      </span>
      <span className="logo-word">twiggy</span>
      <span className="logo-genie">genie</span>
    </div>
  );
}

export function RichText({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith('**') && part.endsWith('**') && part.length > 4 ? (
          <strong key={i}>{part.slice(2, -2)}</strong>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

function icon(name: string, size = 18) {
  const common = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  switch (name) {
    case 'plus': return <svg {...common}><path d="M12 5v14M5 12h14" /></svg>;
    case 'minus': return <svg {...common}><path d="M5 12h14" /></svg>;
    case 'trash': return <svg {...common}><path d="M4 7h16M9 7V5h6v2M7 7l1 12h8l1-12M10 11v5M14 11v5" /></svg>;
    case 'bag': return <svg {...common}><path d="M5 8h14l-1 11H6L5 8Z" /><path d="M9 8V6a3 3 0 0 1 6 0v2" /></svg>;
    case 'menu': return <svg {...common}><path d="M4 7h16M4 12h16M4 17h16" /></svg>;
    case 'close': return <svg {...common}><path d="M6 6l12 12M18 6L6 18" /></svg>;
    case 'edit': return <svg {...common}><path d="M4 20h4l10-10-4-4L4 16v4Z" /><path d="M13.5 6.5l4 4" /></svg>;
    case 'send': return <svg {...common}><path d="M4 12l16-8-5 16-3.5-6.5L4 12Z" /></svg>;
    case 'spark': return <svg {...common}><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z" /><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16Z" /></svg>;
    case 'shield': return <svg {...common}><path d="M12 3l7 3v6c0 4.2-2.9 7.4-7 9-4.1-1.6-7-4.8-7-9V6l7-3Z" /><path d="M9 12l2 2 4-4" /></svg>;
    case 'chevron': return <svg {...common}><path d="M6 9l6 6 6-6" /></svg>;
    case 'clock': return <svg {...common}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>;
    case 'logout': return <svg {...common}><path d="M10 5H6v14h4M14 8l4 4-4 4M18 12H9" /></svg>;
    case 'receipt': return <svg {...common}><path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3Z" /><path d="M9 8h6M9 12h6" /></svg>;
    default: return null;
  }
}
export { icon };

export function TraceRow({ item }: { item: ToolTraceItem }) {
  const pending = Boolean(item.pending) || item.ok === undefined;
  let summary = 'running…';
  if (!pending) {
    const result = item.result ?? {};
    if (!item.ok) summary = String(result?.error?.message ?? 'failed');
    else if (item.name === 'search_restaurants') summary = `${result.total_matches ?? result.results?.length ?? 0} restaurants`;
    else if (item.name === 'get_menu') summary = `${result.dish_count ?? 0} dishes · ${result.compatible_dish_count ?? 0} safe`;
    else if (item.name === 'add_to_cart') summary = result.removed ? `removed ${result.removed.name}` : `cart ${rupees(Number(result.total ?? 0))}`;
    else if (item.name === 'view_cart') summary = result.empty ? 'empty' : `${result.item_count} items · ${rupees(Number(result.total ?? 0))}`;
    else if (item.name === 'preview_order') summary = `confirmation ${String(result.confirmation_id ?? '').slice(0, 12)}…`;
    else if (item.name === 'place_order') summary = `order ${result.order?.id ?? ''} · ${result.order?.status ?? ''}`;
    else if (item.name === 'track_order') summary = `${result.order?.status ?? ''} · ${result.order?.id ?? ''}`;
    else if (item.name === 'cancel_order') summary = `${result.order?.status ?? 'cancelled'}`;
    else if (item.name === 'list_orders') summary = `${result.count ?? 0} orders`;
    else if (item.name === 'clear_cart') summary = 'cart cleared';
    else if (item.name === 'get_my_profile') summary = result.profile?.city ?? 'profile';
  }
  const args = item.arguments && Object.keys(item.arguments).length ? JSON.stringify(item.arguments) : '';
  return (
    <details className={`trace-row ${pending ? 'pending' : item.ok ? 'ok' : 'err'}`}>
      <summary>
        <span className={`tool-dot ${pending ? 'pending' : item.ok ? 'ok' : 'err'}`} />
        <span className="tool-name">{item.name}</span>
        {args && <span className="tool-args">{args}</span>}
        <span className="tool-summary">{summary}</span>
        {!pending && item.duration_ms != null && <span className="tool-time">{item.duration_ms}ms</span>}
        <span className="trace-chevron">{icon('chevron', 14)}</span>
      </summary>
      <div className="trace-detail">
        <div className="trace-detail-label">Arguments</div>
        <pre>{JSON.stringify(item.arguments ?? {}, null, 2)}</pre>
        {!pending && (
          <>
            <div className="trace-detail-label">Result</div>
            <pre>{JSON.stringify(item.result ?? {}, null, 2)}</pre>
          </>
        )}
      </div>
    </details>
  );
}

export function ToolTraceView({ trace, streaming }: { trace: ToolTraceItem[]; streaming?: boolean }) {
  if (!trace.length) return null;
  const totalMs = trace.reduce((sum, t) => sum + (t.duration_ms ?? 0), 0);
  return (
    <div className={`trace-box ${streaming ? 'is-streaming' : ''}`}>
      <div className="trace-head">
        <span className="trace-head-icon">{icon('spark', 15)}</span>
        <span className="trace-title">Tool calls</span>
        <span className="trace-count">{trace.length}</span>
        <span className="trace-total">{streaming ? 'running…' : `${totalMs} ms`}</span>
      </div>
      <div className="trace-list">
        {trace.map((item, i) => <TraceRow key={`${item.id}-${i}`} item={item} />)}
      </div>
    </div>
  );
}

// ---------------- Auth ----------------

export function AuthScreen({ onAuthed }: { onAuthed: (token: string) => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('signup');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [city, setCity] = useState('Bengaluru');
  const [address, setAddress] = useState('MG Road, Bengaluru');
  const [diet, setDiet] = useState('veg');
  const [allergens, setAllergens] = useState<string[]>([]);
  const [budget, setBudget] = useState(500);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  function changeCity(next: string) {
    const oldDefault = `MG Road, ${city}`;
    setCity(next);
    if (!address.trim() || address === oldDefault) setAddress(`MG Road, ${next}`);
  }
  function toggleAllergen(value: string) {
    setAllergens((prev) => (prev.includes(value) ? prev.filter((x) => x !== value) : [...prev, value]));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const res = mode === 'login'
        ? await api('/api/auth/login', { method: 'POST', body: { email, password }, token: null })
        : await api('/api/auth/signup', { method: 'POST', body: { name, email, password, city, address, diet, allergens, budget }, token: null });
      setToken(res.token);
      onAuthed(res.token);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function demo() {
    setError('');
    setBusy(true);
    try {
      const res = await api('/api/eval/token', {
        method: 'POST',
        body: { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500, name: 'Demo Guest' },
        token: null,
      });
      setToken(res.token);
      onAuthed(res.token);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not start the demo.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-page">
      <section className="auth-hero">
        <div className="auth-hero-top">
          <Logo light />
          <span className="hero-badge">AI ordering · 6 Indian cities</span>
        </div>
        <div className="auth-hero-copy">
          <p className="eyebrow">Twiggy Genie</p>
          <h1>
            Dinner, sorted.
            <em>Without the twenty questions.</em>
          </h1>
          <p className="hero-sub">
            Tell Genie what you feel like eating. It checks every dish against your diet and allergies, finds a restaurant that delivers in time, shows you the bill and waits for your yes.
          </p>
          <div className="hero-points">
            <div className="hero-point"><span>{icon('shield', 18)}</span><div><strong>Guardrails in code</strong><small>Allergens and diet are enforced by the server, not just the prompt.</small></div></div>
            <div className="hero-point"><span>{icon('receipt', 18)}</span><div><strong>Preview before you pay</strong><small>A single-use confirmation is required for every order.</small></div></div>
            <div className="hero-point"><span>{icon('clock', 18)}</span><div><strong>Live tracking in chat</strong><small>Placed → Accepted → Preparing → On the way → Delivered.</small></div></div>
          </div>
        </div>
        <div className="hero-art" aria-hidden="true">
          <div className="plate">
            <div className="curry">
              <span className="garnish g1" /><span className="garnish g2" /><span className="garnish g3" />
              <span className="cream c1" /><span className="cream c2" />
            </div>
            <span className="leaf l1" /><span className="leaf l2" />
          </div>
          <div className="float-card fc1"><span className="fc-dot green" />No peanuts, checked</div>
          <div className="float-card fc2"><span className="fc-dot orange" />Spicy · under ₹300</div>
          <div className="float-card fc3"><span className="fc-dot coral" />Arrives in ~21 min</div>
        </div>
        <div className="hero-stats">
          <div><strong>120</strong><span>restaurants</span></div>
          <div><strong>3,000</strong><span>dishes</span></div>
          <div><strong>6</strong><span>cities</span></div>
          <div><strong>11</strong><span>MCP tools</span></div>
        </div>
      </section>

      <section className="auth-panel">
        <div className="auth-card">
          <div className="auth-card-head">
            <div className="auth-mobile-logo"><Logo /></div>
            <p className="eyebrow">{mode === 'signup' ? 'Join Twiggy Genie' : 'Welcome back'}</p>
            <h2>{mode === 'signup' ? 'Let’s get your cravings on record.' : 'Hungry again? Good.'}</h2>
            <p className="auth-sub">{mode === 'signup' ? 'Set your diet, allergies and budget once. Genie remembers every time.' : 'Log in to see your cart, orders and usual.'}</p>
          </div>
          <div className="auth-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={mode === 'login'} className={mode === 'login' ? 'active' : ''} onClick={() => { setMode('login'); setError(''); }}>Log in</button>
            <button type="button" role="tab" aria-selected={mode === 'signup'} className={mode === 'signup' ? 'active' : ''} onClick={() => { setMode('signup'); setError(''); }}>Sign up</button>
          </div>

          <form onSubmit={submit} className="auth-form">
            {mode === 'signup' && (
              <label className="field">
                <span>Your name</span>
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Aarav Sharma" autoComplete="name" />
              </label>
            )}
            <div className={mode === 'signup' ? 'field-row' : ''}>
              <label className="field">
                <span>Email</span>
                <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" autoComplete="email" />
              </label>
              <label className="field">
                <span>Password</span>
                <input type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} placeholder={mode === 'signup' ? 'At least 8 characters' : 'Your password'} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} />
              </label>
            </div>

            {mode === 'signup' && (
              <>
                <div className="field-row">
                  <label className="field">
                    <span>City</span>
                    <select value={city} onChange={(e) => changeCity(e.target.value)}>
                      {CITIES.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </label>
                  <label className="field">
                    <span>Diet</span>
                    <select value={diet} onChange={(e) => setDiet(e.target.value)}>
                      {DIET_OPTIONS.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
                    </select>
                  </label>
                </div>
                <label className="field">
                  <span>Delivery address</span>
                  <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Flat, street, area" autoComplete="street-address" />
                </label>
                <div className="field">
                  <span>Allergens we must never add <small>tap any that apply</small></span>
                  <div className="chip-grid">
                    {ALLERGEN_OPTIONS.map((a) => (
                      <button type="button" key={a.value} className={`chip ${allergens.includes(a.value) ? 'chip-on' : ''}`} onClick={() => toggleAllergen(a.value)} aria-pressed={allergens.includes(a.value)}>
                        {allergens.includes(a.value) ? '✓ ' : ''}{a.label}
                      </button>
                    ))}
                  </div>
                </div>
                <label className="field">
                  <span>Default budget per order</span>
                  <div className="budget-input"><span>₹</span><input type="number" min={50} max={200000} value={budget} onChange={(e) => setBudget(Number(e.target.value))} /></div>
                </label>
              </>
            )}

            {error && <div className="form-error" role="alert">{error}</div>}
            <button type="submit" className="btn btn-primary btn-wide" disabled={busy}>
              {busy ? 'One moment…' : mode === 'signup' ? 'Create my account' : 'Log in'}
            </button>
          </form>

          <div className="auth-divider"><span>or skip the form</span></div>
          <button type="button" className="btn btn-demo btn-wide" onClick={demo} disabled={busy}>
            <span className="demo-spark">{icon('spark', 17)}</span>
            <span><strong>Try the demo profile</strong><small>Vegetarian · peanut allergy · Bengaluru · ₹500 budget</small></span>
          </button>
          <p className="auth-fineprint">Every account gets its own private cart, orders and confirmations.</p>
        </div>
      </section>
    </div>
  );
}

// ---------------- Profile modal ----------------

export function ProfileModal({ user, onClose, onSaved }: { user: UserProfile; onClose: () => void; onSaved: (u: UserProfile) => void }) {
  const [name, setName] = useState(user.name);
  const [city, setCity] = useState(user.city);
  const [address, setAddress] = useState(user.address);
  const [diet, setDiet] = useState(user.diet);
  const [allergens, setAllergens] = useState<string[]>(user.allergens);
  const [budget, setBudget] = useState(user.budget);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function toggleAllergen(value: string) {
    setAllergens((prev) => (prev.includes(value) ? prev.filter((x) => x !== value) : [...prev, value]));
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const res = await api('/api/me', { method: 'PATCH', body: { name, city, address, diet, allergens, budget } });
      onSaved(res.user);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save your profile.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Edit profile">
        <div className="modal-head">
          <div>
            <p className="eyebrow">Your preferences</p>
            <h3>Profile & guardrails</h3>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close profile">{icon('close', 20)}</button>
        </div>
        <form onSubmit={save} className="profile-form">
          <div className="field-row">
            <label className="field"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} required /></label>
            <label className="field"><span>Default budget</span><div className="budget-input"><span>₹</span><input type="number" min={50} max={200000} value={budget} onChange={(e) => setBudget(Number(e.target.value))} /></div></label>
          </div>
          <div className="field-row">
            <label className="field"><span>City</span><select value={city} onChange={(e) => setCity(e.target.value)}>{CITIES.map((c) => <option key={c} value={c}>{c}</option>)}</select></label>
            <label className="field"><span>Diet</span><select value={diet} onChange={(e) => setDiet(e.target.value as UserProfile['diet'])}>{DIET_OPTIONS.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}</select></label>
          </div>
          <label className="field"><span>Delivery address</span><input value={address} onChange={(e) => setAddress(e.target.value)} required /></label>
          <div className="field">
            <span>Never add these allergens</span>
            <div className="chip-grid">
              {ALLERGEN_OPTIONS.map((a) => (
                <button type="button" key={a.value} className={`chip ${allergens.includes(a.value) ? 'chip-on' : ''}`} onClick={() => toggleAllergen(a.value)} aria-pressed={allergens.includes(a.value)}>
                  {allergens.includes(a.value) ? '✓ ' : ''}{a.label}
                </button>
              ))}
            </div>
          </div>
          <p className="profile-note">Changes apply immediately. Items already in your cart are checked again before Genie previews or places an order.</p>
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save profile'}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ---------------- Cart ----------------

export function CartPanel({
  cart, busyDish, onUpdateQty, onRemove, onClear, onPreview, disabled,
}: {
  cart: CartSummary | null;
  busyDish: string | null;
  onUpdateQty: (dishId: string, qty: number) => void;
  onRemove: (dishId: string) => void;
  onClear: () => void;
  onPreview: () => void;
  disabled?: boolean;
}) {
  const [confirmClear, setConfirmClear] = useState(false);
  if (!cart || cart.empty || !cart.restaurant) {
    return (
      <div className="panel-card cart-card">
        <div className="panel-card-head">
          <h3><span className="head-icon">{icon('bag', 18)}</span> Your cart</h3>
          <span className="count-pill">0</span>
        </div>
        <div className="cart-empty">
          <div className="empty-bowl" aria-hidden="true"><span /></div>
          <strong>Nothing here yet</strong>
          <p>Tell Genie what you’re craving. It checks your diet and allergies before adding anything.</p>
        </div>
      </div>
    );
  }
  return (
    <div className="panel-card cart-card">
      <div className="panel-card-head">
        <h3><span className="head-icon">{icon('bag', 18)}</span> Your cart</h3>
        <span className="count-pill">{cart.item_count}</span>
      </div>
      <div className="cart-restaurant">
        <div>
          <strong>{cart.restaurant.name}</strong>
          <span>{cart.restaurant.cuisine} · ★ {cart.restaurant.rating} · {cart.restaurant.city}</span>
        </div>
        <span className={`open-dot ${cart.restaurant.is_open ? 'open' : 'closed'}`}>{cart.restaurant.is_open ? 'Open' : 'Closed'}</span>
      </div>
      <div className="cart-items">
        {cart.items.map((item) => (
          <div className={`cart-item ${busyDish === item.dish_id ? 'busy' : ''}`} key={item.dish_id}>
            <div className="cart-item-main">
              <div className="cart-item-name">
                <span className={`veg-mark ${item.veg_type === 'veg' ? 'veg' : item.veg_type === 'egg' ? 'egg' : 'nonveg'}`} />
                <strong>{item.name}</strong>
              </div>
              <div className="cart-item-meta">
                <span>{rupees(item.unit_price)} each</span>
                <span>Spice {item.spice_level}/5</span>
                {item.allergens.length > 0 && <span className="allergen-note">contains {item.allergens.join(', ')}</span>}
              </div>
            </div>
            <div className="cart-item-side">
              <div className="qty-control" aria-label={`Quantity for ${item.name}`}>
                <button type="button" disabled={disabled || busyDish === item.dish_id} onClick={() => onRemove(item.dish_id)} aria-label={`Remove ${item.name}`}>{item.quantity === 1 ? icon('trash', 14) : icon('minus', 14)}</button>
                <span>{item.quantity}</span>
                <button type="button" disabled={disabled || busyDish === item.dish_id || item.quantity >= 50} onClick={() => onUpdateQty(item.dish_id, item.quantity + 1)} aria-label={`Add one more ${item.name}`}>{icon('plus', 14)}</button>
              </div>
              <span className="line-total">{rupees(item.line_total)}</span>
            </div>
          </div>
        ))}
      </div>
      <div className="bill">
        <div><span>Item total</span><span>{rupees(cart.subtotal)}</span></div>
        <div><span>Delivery</span><span className={cart.delivery_fee === 0 ? 'free' : ''}>{cart.delivery_fee === 0 ? 'FREE' : rupees(cart.delivery_fee)}</span></div>
        <div><span>GST (5%)</span><span>{rupees(cart.tax)}</span></div>
        <div className="bill-total"><span>To pay</span><strong>{rupees(cart.total)}</strong></div>
      </div>
      {cart.requires_extra_confirmation && (
        <div className="cart-alert amber">Above ₹2,000 — Genie will ask you to confirm the higher amount before placing it.</div>
      )}
      {cart.over_budget && !cart.requires_extra_confirmation && (
        <div className="cart-alert">This is above your default budget of {rupees(cart.budget)}.</div>
      )}
      {!cart.can_order && (
        <div className="cart-alert red">{cart.restaurant.is_open ? 'This restaurant is outside your delivery city.' : 'This restaurant is closed now and cannot take orders.'}</div>
      )}
      <div className="cart-actions">
        <button type="button" className="btn btn-primary btn-wide" onClick={onPreview} disabled={disabled}>
          {icon('spark', 16)} Ask Genie to preview
        </button>
        {confirmClear ? (
          <div className="confirm-clear">
            <span>Clear the whole cart?</span>
            <button type="button" className="btn btn-small btn-ghost" onClick={() => setConfirmClear(false)}>Keep it</button>
            <button type="button" className="btn btn-small btn-danger" onClick={() => { setConfirmClear(false); onClear(); }} disabled={disabled}>Clear</button>
          </div>
        ) : (
          <button type="button" className="link-btn" onClick={() => setConfirmClear(true)} disabled={disabled}>Clear cart</button>
        )}
      </div>
      <p className="cart-footnote">{icon('shield', 13)} Nothing is ordered until you reply “yes” in chat.</p>
    </div>
  );
}

// ---------------- Orders ----------------

export function StatusStepper({ order, compact = false }: { order: Order; compact?: boolean }) {
  const cancelled = order.status === 'CANCELLED';
  const reached = new Set(order.status_history.map((h) => h.status));
  reached.add(order.status);
  const currentIndex = STATUS_STEPS.indexOf(order.status);
  return (
    <div className={`stepper ${cancelled ? 'cancelled' : ''} ${compact ? 'compact' : ''}`}>
      {STATUS_STEPS.map((step, i) => {
        const done = reached.has(step) && (cancelled || currentIndex >= i);
        const current = order.status === step;
        return (
          <div className={`step ${done ? 'done' : ''} ${current ? 'current' : ''}`} key={step}>
            <span className="step-dot">{done && !current ? '✓' : current ? <span className="step-pulse" /> : i + 1}</span>
            <span className="step-label">{STATUS_LABELS[step]}</span>
          </div>
        );
      })}
    </div>
  );
}

function formatClock(iso: string): string {
  try { return new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }); } catch { return ''; }
}

export function OrderTracker({ order, onCancel, cancelling, variant = 'panel' }: { order: Order; onCancel?: (id: string) => void; cancelling?: string | null; variant?: 'panel' | 'chat' }) {
  const cancelled = order.status === 'CANCELLED';
  const last = order.status_history[order.status_history.length - 1];
  const note = cancelled ? (last?.note || STATUS_NOTES.CANCELLED) : STATUS_NOTES[order.status] ?? '';
  if (variant === 'chat') {
    return (
      <div className={`live-order-card ${cancelled ? 'is-cancelled' : ''}`}>
        <div className="live-order-head">
          <div className="live-order-title">
            {order.is_active && <span className="live-dot" />}
            <span>{order.is_active ? 'Live order' : cancelled ? 'Order cancelled' : 'Order delivered'}</span>
            <span className="live-order-id">{order.id}</span>
          </div>
          <span className={`status-badge status-${order.status.toLowerCase()}`}>{STATUS_LABELS[order.status] ?? order.status}</span>
        </div>
        <div className="live-order-rest">{order.restaurant.name} · {order.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')} · {rupees(order.total)}</div>
        <StatusStepper order={order} compact />
        <div className="live-order-foot">
          <span>{note}</span>
          {order.can_cancel && onCancel && (
            <button type="button" className="btn btn-small btn-ghost" onClick={() => onCancel(order.id)} disabled={cancelling === order.id}>
              {cancelling === order.id ? 'Cancelling…' : 'Cancel order'}
            </button>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className={`order-card ${cancelled ? 'is-cancelled' : ''}`}>
      <div className="order-card-head">
        <div>
          <span className="order-id">{order.id}</span>
          <strong>{order.restaurant.name}</strong>
        </div>
        <span className={`status-badge status-${order.status.toLowerCase()}`}>{STATUS_LABELS[order.status] ?? order.status}</span>
      </div>
      <StatusStepper order={order} compact />
      <p className="order-note">{note}</p>
      <div className="order-meta">
        <span>{order.item_count} item{order.item_count > 1 ? 's' : ''} · {rupees(order.total)}</span>
        <span>{order.is_active ? `Next update in ~${order.next_update_in_seconds ?? 0}s` : `Placed at ${formatClock(order.placed_at)}`}</span>
      </div>
      {order.can_cancel && onCancel && (
        <button type="button" className="btn btn-small btn-ghost btn-wide" onClick={() => onCancel(order.id)} disabled={cancelling === order.id}>
          {cancelling === order.id ? 'Cancelling…' : 'Cancel order'}
        </button>
      )}
    </div>
  );
}

// ---------------- Small bits ----------------

export function Notice({ kind = 'info', children }: { kind?: 'info' | 'error'; children: ReactNode }) {
  return <div className={`notice notice-${kind}`} role={kind === 'error' ? 'alert' : 'status'}>{children}</div>;
}

export function PlannerBadge({ health }: { health: HealthInfo | null }) {
  if (!health) return null;
  const llm = health.planner === 'llm';
  return (
    <span className={`planner-badge ${llm ? 'llm' : ''}`} title={llm ? `LLM planner: ${health.llm_model}` : 'Built-in deterministic planner. Add an LLM key to enable the LLM planner.'}>
      <span className="planner-dot" />
      {llm ? `LLM · ${health.llm_model}` : 'Local planner'}
    </span>
  );
}
