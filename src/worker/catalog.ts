import type { D1Database } from './env';
import { loadCatalog, type Dish, type Restaurant, type User } from './db';
import {
  haversineKm,
  roundKm,
  travelMinutes,
  type Allergen,
  type Diet,
} from '../shared/core';

export interface SafetyResult {
  compatible: boolean;
  reasons: string[];
  code?: 'ALLERGEN_CONFLICT' | 'DIET_CONFLICT';
}

/** Hard guardrail: a dish is allowed only if it passes BOTH diet and allergen checks. */
export function checkDishSafety(
  user: Pick<User, 'diet' | 'allergens'>,
  dish: Pick<Dish, 'veg_type' | 'jain_friendly' | 'allergens'>,
  overrides?: { diet?: Diet; allergens?: Allergen[] },
): SafetyResult {
  const diet = overrides?.diet ?? user.diet;
  const allergens = overrides?.allergens ?? user.allergens;
  const hits = dish.allergens.filter((a) => allergens.includes(a));
  const reasons: string[] = [];
  let code: SafetyResult['code'];

  if (hits.length > 0) {
    reasons.push(`Contains ${hits.join(', ')} (your allergen${hits.length > 1 ? 's' : ''})`);
    code = 'ALLERGEN_CONFLICT';
  }

  let dietOk = true;
  if (diet === 'veg') dietOk = dish.veg_type === 'veg';
  else if (diet === 'jain') dietOk = dish.veg_type === 'veg' && dish.jain_friendly;
  else if (diet === 'egg') dietOk = dish.veg_type === 'veg' || dish.veg_type === 'egg';
  else dietOk = true;

  if (!dietOk) {
    reasons.push(
      diet === 'jain'
        ? 'Not Jain-friendly (must be pure veg and marked Jain-friendly)'
        : diet === 'veg'
          ? 'Not vegetarian'
          : 'Contains meat and is not eggetarian-friendly',
    );
    if (!code) code = 'DIET_CONFLICT';
  }
  return { compatible: reasons.length === 0, reasons, code };
}

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'at', 'to', 'for', 'from', 'with', 'without', 'me', 'my', 'i',
  'want', 'need', 'order', 'get', 'give', 'find', 'show', 'please', 'something', 'anything', 'some', 'food',
  'restaurant', 'restaurants', 'dish', 'dishes', 'menu', 'under', 'below', 'within', 'budget', 'max', 'rs', 'inr',
  'rupees', 'min', 'mins', 'minute', 'minutes', 'arrives', 'arrive', 'delivery', 'deliver', 'eta', 'spicy', 'spice',
  'less', 'mild', 'very', 'extra', 'nice', 'good', 'best', 'light', 'lunch', 'dinner', 'breakfast', 'snack',
  'veg', 'vegetarian', 'vegan', 'jain', 'nonveg', 'non', 'eggetarian', 'allergic', 'allergy', 'free', 'no', 'not',
  'avoid', 'whatever', 'they', 'recommend', 'recommends', 'today', 'now', 'quick', 'quickly', 'fast', 'cheap',
  'affordable', 'office', 'party', 'people', 'person', 'two', 'three', 'four', 'five', 'one', 'it', 'that', 'this',
  'is', 'are', 'am', 'be', 'can', 'could', 'would', 'should', 'do', 'does', 'make', 'take', 'add', 'x', 'pcs',
]);

export function stemToken(token: string): string {
  const t = token.toLowerCase();
  if (t.length > 3 && t.endsWith('ies')) return `${t.slice(0, -3)}y`;
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss') && !t.endsWith('us')) return t.slice(0, -1);
  return t;
}

export function tokenize(text: string): string[] {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .map(stemToken);
}

export function keywordTokens(text: string): string[] {
  return tokenize(text).filter((t) => t.length > 1 && !/^\d+$/.test(t) && !STOPWORDS.has(t));
}

export interface SearchParams {
  city?: string;
  query?: string;
  cuisine?: string;
  restaurant_id?: string;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  max_delivery_minutes?: number;
  spice_min?: number;
  spice_max?: number;
  veg_only?: boolean;
  jain_only?: boolean;
  include_closed?: boolean;
  sort?: 'relevance' | 'eta' | 'rating' | 'price';
  limit?: number;
}

export interface MenuParams {
  only_compatible?: boolean;
  max_price?: number;
  category?: string;
}

/** Search flags can only narrow the profile diet, never widen it. */
export function narrowerDiet(profileDiet: Diet, vegOnly?: boolean, jainOnly?: boolean): Diet {
  if (jainOnly) return 'jain';
  if (!vegOnly) return profileDiet;
  return profileDiet === 'jain' ? 'jain' : 'veg';
}

function matcher(tokens: string[], text: string): number {
  if (tokens.length === 0) return 0;
  const textTokens = new Set(tokenize(text));
  let hits = 0;
  for (const t of tokens) if (textTokens.has(t)) hits++;
  return hits;
}

export async function searchRestaurants(db: D1Database, user: User, params: SearchParams) {
  const catalog = await loadCatalog(db);
  const city = params.city ?? user.city;
  const origin = city === user.city ? { lat: user.lat, lng: user.lng } : cityCenter(city);
  const qTokens = keywordTokens(params.query ?? '');
  const maxEta = params.max_eta_minutes ?? params.max_delivery_minutes;
  const sort = params.sort ?? 'relevance';
  const limit = Math.min(Math.max(Math.trunc(params.limit ?? 8), 1), 20);
  const diet = narrowerDiet(user.diet, params.veg_only, params.jain_only);
  const cuisine = params.cuisine?.trim().toLowerCase();

  const results: Array<Record<string, unknown> & { _score: number; _price: number; _eta: number; _rating: number }> = [];

  for (const restaurant of catalog.restaurants) {
    if (restaurant.city.toLowerCase() !== city.toLowerCase()) continue;
    if (params.restaurant_id && restaurant.id !== params.restaurant_id) continue;
    if (!params.include_closed && !restaurant.is_open) continue;
    if (params.min_rating != null && restaurant.rating < params.min_rating) continue;
    if (cuisine && restaurant.cuisine.toLowerCase() !== cuisine) continue;

    const distance = haversineKm(origin, { lat: restaurant.lat, lng: restaurant.lng });
    const travel = travelMinutes(distance);
    const menu = catalog.dishesByRestaurant.get(restaurant.id) ?? [];

    const nameOverlap = matcher(qTokens, restaurant.name);
    const cuisineOverlap = matcher(qTokens, restaurant.cuisine);
    const restaurantTextOverlap = nameOverlap * 2 + cuisineOverlap;
    const queryMentionsRestaurant = qTokens.length === 0 || restaurantTextOverlap > 0;

    const baseEligible = menu.filter((dish) => {
      if (!checkDishSafety(user, dish, { diet }).compatible) return false;
      if (params.max_price != null && dish.price > params.max_price) return false;
      if (params.spice_min != null && dish.spice_level < params.spice_min) return false;
      if (params.spice_max != null && dish.spice_level > params.spice_max) return false;
      return true;
    });

    let matchingDishes: Dish[];
    if (qTokens.length === 0) {
      matchingDishes = baseEligible;
    } else if (queryMentionsRestaurant && qTokens.some((t) => /^[a-z]+$/.test(t))) {
      // Query matched the restaurant's name/cuisine, so its whole safe menu is relevant.
      matchingDishes = baseEligible;
    } else {
      matchingDishes = baseEligible.filter((dish) => matcher(qTokens, dish.name) > 0);
    }
    if (matchingDishes.length === 0) continue;

    const eta = Math.min(...matchingDishes.map((d) => d.prep_minutes + travel));
    if (maxEta != null && eta > maxEta) continue;

    const bestDish = [...matchingDishes].sort((a, b) => {
      const bm = matcher(qTokens, b.name) - matcher(qTokens, a.name);
      if (bm !== 0) return bm;
      if (b.rating !== a.rating) return b.rating - a.rating;
      return a.price - b.price;
    })[0];

    results.push({
      _score: restaurantTextOverlap + matcher(qTokens, bestDish.name) + (qTokens.length === 0 ? restaurant.rating : 0),
      _price: bestDish.price,
      _eta: eta,
      _rating: restaurant.rating,
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      description: restaurant.description,
      rating: restaurant.rating,
      price_band: restaurant.price_band,
      is_open: restaurant.is_open,
      open_hours: restaurant.open_hours,
      distance_km: roundKm(distance),
      travel_minutes: travel,
      /** Fastest compatible dish (after all dish filters) + travel time. */
      eta_minutes: eta,
      matching_dish_count: matchingDishes.length,
      best_dish: {
        id: bestDish.id,
        name: bestDish.name,
        price: bestDish.price,
        prep_minutes: bestDish.prep_minutes,
        eta_minutes: bestDish.prep_minutes + travel,
        spice_level: bestDish.spice_level,
        veg_type: bestDish.veg_type,
        jain_friendly: bestDish.jain_friendly,
        rating: bestDish.rating,
        allergens: bestDish.allergens,
      },
    });
  }

  results.sort((a, b) => {
    if (sort === 'eta') return a._eta - b._eta || b._rating - a._rating;
    if (sort === 'rating') return b._rating - a._rating || a._eta - b._eta;
    if (sort === 'price') return a._price - b._price || b._rating - a._rating;
    return b._score - a._score || b._rating - a._rating || a._eta - b._eta;
  });

  const total = results.length;
  const cleaned = results.slice(0, limit).map(({ _score, _price, _eta, _rating, ...rest }) => rest);
  return {
    city,
    sort,
    total_matches: total,
    applied_constraints: {
      diet,
      allergens: user.allergens,
      cuisine: params.cuisine ?? null,
      max_price: params.max_price ?? null,
      min_rating: params.min_rating ?? null,
      max_eta_minutes: maxEta ?? null,
      open_only: !params.include_closed,
    },
    results: cleaned,
  };
}

function cityCenter(city: string): { lat: number; lng: number } {
  // Local import avoids a circular dependency at module load.
  const centers: Record<string, { lat: number; lng: number }> = {
    Bengaluru: { lat: 12.9716, lng: 77.5946 },
    Mumbai: { lat: 19.076, lng: 72.8777 },
    Delhi: { lat: 28.6139, lng: 77.209 },
    Hyderabad: { lat: 17.385, lng: 78.4867 },
    Chennai: { lat: 13.0827, lng: 80.2707 },
    Pune: { lat: 18.5204, lng: 73.8567 },
  };
  return centers[city] ?? centers.Bengaluru;
}

export async function getMenu(db: D1Database, user: User, restaurantId: string, params: MenuParams = {}) {
  const catalog = await loadCatalog(db);
  const restaurant = catalog.restaurantById.get(restaurantId);
  if (!restaurant) return null;
  const origin = restaurant.city === user.city ? { lat: user.lat, lng: user.lng } : cityCenter(restaurant.city);
  const distance = haversineKm(origin, { lat: restaurant.lat, lng: restaurant.lng });
  const travel = travelMinutes(distance);
  const category = params.category?.trim().toLowerCase();
  const categoryTokens = keywordTokens(params.category ?? '');

  let dishes = catalog.dishesByRestaurant.get(restaurantId) ?? [];
  if (category) {
    dishes = dishes.filter((d) => d.name.toLowerCase().includes(category) || matcher(categoryTokens, d.name) > 0);
  }
  const maxPrice = params.max_price;
  if (maxPrice != null) dishes = dishes.filter((d) => d.price <= maxPrice);

  const decorated = dishes.map((dish) => {
    const safety = checkDishSafety(user, dish);
    return {
      id: dish.id,
      name: dish.name,
      price: dish.price,
      veg_type: dish.veg_type,
      jain_friendly: dish.jain_friendly,
      spice_level: dish.spice_level,
      allergens: dish.allergens,
      prep_minutes: dish.prep_minutes,
      rating: dish.rating,
      eta_minutes: dish.prep_minutes + travel,
      compatible: safety.compatible,
      safety_reasons: safety.reasons,
    };
  });

  if (params.only_compatible) dishes = dishes.filter((d) => checkDishSafety(user, d).compatible);
  decorated.sort((a, b) => {
    if (a.compatible !== b.compatible) return a.compatible ? -1 : 1;
    return b.rating - a.rating || a.price - b.price;
  });
  if (params.only_compatible) decorated.splice(0, decorated.length, ...decorated.filter((d) => d.compatible));

  const compatibleDishes = decorated.filter((d) => d.compatible);
  const fastest = compatibleDishes.length
    ? Math.min(...compatibleDishes.map((d) => d.eta_minutes))
    : null;

  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      description: restaurant.description,
      rating: restaurant.rating,
      price_band: restaurant.price_band,
      is_open: restaurant.is_open,
      open_hours: restaurant.open_hours,
      distance_km: roundKm(distance),
      travel_minutes: travel,
      eta_minutes: fastest,
      can_order: restaurant.is_open && restaurant.city === user.city,
    },
    applied_constraints: {
      diet: user.diet,
      allergens: user.allergens,
      only_compatible: Boolean(params.only_compatible),
      max_price: params.max_price ?? null,
      category: params.category ?? null,
    },
    dish_count: decorated.length,
    compatible_dish_count: compatibleDishes.length,
    dishes: decorated,
  };
}

export function dishIsSafeForUser(user: User, dish: Dish): boolean {
  return checkDishSafety(user, dish).compatible;
}

export function restaurantMatchesName(restaurant: Restaurant, name: string): boolean {
  const cleaned = name.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const rname = restaurant.name.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').trim();
  if (!cleaned) return false;
  if (rname === cleaned) return true;
  const tokens = cleaned.split(' ').filter((t) => t.length > 1);
  const rTokens = new Set(rname.split(' '));
  if (tokens.length === 0) return false;
  const hits = tokens.filter((t) => rTokens.has(t)).length;
  return hits >= Math.max(1, Math.ceil(tokens.length * 0.6));
}
