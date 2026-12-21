/** Shared constants and pure pricing / city helpers (safe on both Worker and browser). */

export type Diet = 'veg' | 'jain' | 'egg' | 'nonveg';

export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'] as const;
export type Allergen = (typeof ALLERGENS)[number];

export const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'] as const;
export type City = (typeof CITIES)[number];

export const CITY_CENTERS: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

export const CUISINES = [
  'South Indian',
  'Chinese',
  'Street Food',
  'Healthy',
  'North Indian',
  'Seafood',
  'Biryani',
  'Desserts',
] as const;

/** Pricing, in whole rupees. */
export const FREE_DELIVERY_SUBTOTAL = 299;
export const DELIVERY_FEE = 25;
export const GST_RATE = 0.05;
export const HIGH_VALUE_LIMIT = 2000;
export const CONFIRMATION_TTL_SECONDS = 600;
export const MAX_ITEM_QTY = 50;
/** Average delivery speed used for travel time: 24 km/h. */
export const DELIVERY_SPEED_KMH = 24;

export interface PriceBreakdown {
  subtotal: number;
  delivery_fee: number;
  tax: number;
  total: number;
}

export function priceCart(items: Array<{ price: number; quantity: number }>): PriceBreakdown {
  const subtotal = items.reduce((sum, item) => sum + Math.round(item.price) * item.quantity, 0);
  if (subtotal <= 0) return { subtotal: 0, delivery_fee: 0, tax: 0, total: 0 };
  const delivery_fee = subtotal >= FREE_DELIVERY_SUBTOTAL ? 0 : DELIVERY_FEE;
  const tax = Math.round(subtotal * GST_RATE);
  return { subtotal, delivery_fee, tax, total: subtotal + delivery_fee + tax };
}

export function normalizeDiet(input: unknown): Diet {
  const value = String(input ?? '').trim().toLowerCase().replace(/[\s_-]/g, '');
  if (value === 'veg' || value === 'vegetarian') return 'veg';
  if (value === 'jain') return 'jain';
  if (value === 'egg' || value === 'eggetarian' || value === 'eggeterian') return 'egg';
  if (value === 'nonveg' || value === 'nonvegetarian' || value === 'meat' || value === 'any') return 'nonveg';
  throw new Error('diet must be one of veg, jain, eggetarian, nonveg');
}

export function normalizeAllergens(input: unknown): Allergen[] {
  if (input == null) return [];
  const raw = Array.isArray(input) ? input : String(input).split(/[,;]/);
  const out = new Set<Allergen>();
  for (const item of raw) {
    const v = String(item).trim().toLowerCase().replace(/[\s-]/g, '_');
    const map: Record<string, Allergen> = {
      dairy: 'dairy', milk: 'dairy',
      gluten: 'gluten', wheat: 'gluten',
      soy: 'soy', soya: 'soy',
      peanut: 'peanut', peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut',
      tree_nut: 'tree_nut', tree_nuts: 'tree_nut', treenut: 'tree_nut', treenuts: 'tree_nut', nuts: 'tree_nut', nut: 'tree_nut',
      egg: 'egg', eggs: 'egg',
      shellfish: 'shellfish', prawn: 'shellfish', shrimp: 'shellfish',
    };
    const mapped = map[v];
    if (!mapped) throw new Error(`Unknown allergen "${item}". Allowed: ${ALLERGENS.join(', ')}`);
    out.add(mapped);
  }
  return [...out].sort();
}

export function normalizeCity(input: unknown, fallback = 'Bengaluru'): string {
  const value = String(input ?? '').trim().toLowerCase();
  if (!value) return fallback;
  const found = CITIES.find((c) => c.toLowerCase() === value);
  if (!found) throw new Error(`city must be one of ${CITIES.join(', ')}`);
  return found;
}

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function travelMinutes(distanceKm: number): number {
  if (distanceKm <= 0.01) return 0;
  return Math.max(1, Math.ceil((distanceKm / DELIVERY_SPEED_KMH) * 60));
}

export function roundKm(km: number): number {
  return Math.round(km * 10) / 10;
}

export function formatRupees(amount: number): string {
  return `₹${Math.round(amount).toLocaleString('en-IN')}`;
}

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number] | 'CANCELLED';

export const STATUS_LABELS: Record<string, string> = {
  PLACED: 'Placed',
  ACCEPTED: 'Accepted',
  PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};
