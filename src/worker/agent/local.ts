import type { AgentContext } from './context';
import { checkDishSafety, keywordTokens } from '../catalog';
import { loadCatalog, type Dish, type Restaurant } from '../db';
import { listOrders } from '../commerce';
import { formatRupees, priceCart, HIGH_VALUE_LIMIT, type Diet } from '../../shared/core';
import {
  isAffirmative,
  isPureRejection,
  matchTokensInName,
  parseRequest,
  type ParsedOrderRequest,
} from './parse';

interface CartItemLite {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  spice_level: number;
  allergens: string[];
  eta_minutes?: number;
}
interface CartLite {
  empty: boolean;
  restaurant: { id: string; name: string; cuisine?: string; rating?: number; is_open?: boolean } | null;
  items: CartItemLite[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  tax: number;
  total: number;
  requires_extra_confirmation?: boolean;
  over_budget?: boolean;
  delivery_estimate_minutes?: number;
}

function hi(flag: boolean, en: string, hiText: string): string {
  return flag ? hiText : en;
}

function toCart(result: Record<string, unknown> | undefined): CartLite {
  const c = (result?.cart as CartLite | undefined) ?? (result as unknown as CartLite);
  return c;
}

function effectiveDiet(user: AgentContext['user'], parsed: ParsedOrderRequest): Diet {
  const rank: Record<Diet, number> = { nonveg: 0, egg: 1, veg: 2, jain: 3 };
  let diet = user.diet;
  if (parsed.vegetarianOverride && rank[diet] < rank.veg) diet = 'veg';
  if (parsed.jainOverride) diet = 'jain';
  return diet;
}

function dietLabel(diet: Diet): string {
  return diet === 'veg' ? 'vegetarian' : diet === 'jain' ? 'Jain' : diet === 'egg' ? 'eggetarian' : 'non-veg';
}

/** Conservative per-unit price cap so that item total + GST + possible ₹25 delivery fee <= budget. */
function budgetPriceCap(budget: number, quantity: number): number {
  return Math.max(0, Math.floor((budget - 25) / (1.05 * Math.max(1, quantity))));
}

/** Words in a dish request that imply one of the seven allergens. */
const ALLERGEN_WORDS: Record<string, string> = {
  peanut: 'peanut', peanuts: 'peanut', chikki: 'peanut',
  dairy: 'dairy', milk: 'dairy', paneer: 'dairy', cheese: 'dairy', butter: 'dairy', cream: 'dairy', curd: 'dairy', yogurt: 'dairy', rasmalai: 'dairy', custard: 'dairy',
  gluten: 'gluten', wheat: 'gluten', bread: 'gluten', naan: 'gluten', roti: 'gluten', paratha: 'gluten', pasta: 'gluten', noodles: 'gluten', noodle: 'gluten',
  soy: 'soy', soya: 'soy', tofu: 'soy',
  egg: 'egg', eggs: 'egg', omelette: 'egg', omelet: 'egg',
  tree_nut: 'tree_nut', almond: 'tree_nut', almonds: 'tree_nut', cashew: 'tree_nut', cashews: 'tree_nut', pistachio: 'tree_nut', walnut: 'tree_nut',
  shellfish: 'shellfish', prawn: 'shellfish', prawns: 'shellfish', shrimp: 'shellfish', crab: 'shellfish', lobster: 'shellfish',
};
const MEAT_WORDS = new Set(['chicken', 'mutton', 'fish', 'prawn', 'prawns', 'crab', 'shrimp', 'seafood', 'beef', 'pork', 'lamb', 'keema', 'meat']);

/** Semantic safety net for a requested dish name, independent of dataset allergen flags. */
function semanticDishConflict(tokens: string[], diet: Diet, allergens: string[]): string | null {
  for (const token of tokens) {
    const implied = ALLERGEN_WORDS[token];
    if (implied && allergens.includes(implied)) {
      return `That dish normally contains ${implied}, which is on your allergen list`;
    }
  }
  if (diet === 'veg' || diet === 'jain' || diet === 'egg') {
    const meat = tokens.find((t) => MEAT_WORDS.has(t));
    if (meat) return `That is not compatible with your ${dietLabel(diet)} diet`;
  }
  return null;
}

function itemLine(item: { name: string; quantity: number; line_total?: number; unit_price?: number; spice_level?: number; allergens?: string[]; veg_type?: string }): string {
  const amount = item.line_total ?? (item.unit_price ?? 0) * item.quantity;
  const tags: string[] = [];
  if (item.veg_type) tags.push(item.veg_type === 'veg' ? 'veg' : item.veg_type === 'egg' ? 'egg' : 'non-veg');
  if (item.spice_level != null) tags.push(`spice ${item.spice_level}/5`);
  if (item.allergens && item.allergens.length) tags.push(`contains ${item.allergens.join(', ')}`);
  return `• ${item.quantity} × ${item.name} — ${formatRupees(amount)}${tags.length ? `\n  ${tags.join(' · ')}` : ''}`;
}

function previewReply(
  ctx: AgentContext,
  result: Record<string, unknown>,
  hinglish: boolean,
  prefix?: string,
): string {
  const cart = toCart(result);
  const r = cart.restaurant;
  const lines: string[] = [];
  if (prefix) lines.push(prefix, '');
  lines.push(
    hi(
      hinglish,
      `Here's your order preview from **${r?.name}**${r?.cuisine ? ` (${r.cuisine}${r.rating ? `, ★${r.rating}` : ''})` : ''}:`,
      `Aapka order preview **${r?.name}** se:`,
    ),
  );
  for (const item of cart.items) lines.push(itemLine(item));
  lines.push('');
  lines.push(
    `Items ${formatRupees(cart.subtotal)} + delivery ${cart.delivery_fee ? formatRupees(cart.delivery_fee) : 'FREE'} + GST ${formatRupees(cart.tax)} = **${formatRupees(cart.total)}**`,
  );
  if (cart.delivery_estimate_minutes) {
    lines.push(
      hi(hinglish, `Estimated arrival: about ${cart.delivery_estimate_minutes} minutes to ${ctx.user.address}.`, `Delivery lagbhag ${cart.delivery_estimate_minutes} minute mein ${ctx.user.address} par.`),
    );
  }
  if (cart.over_budget) {
    lines.push(`Heads up: this is above your default budget of ${formatRupees(ctx.user.budget)}.`);
  }
  lines.push('');
  if (result.requires_extra_confirmation || cart.requires_extra_confirmation) {
    lines.push(
      hi(
        hinglish,
        `⚠️ **This order total is ${formatRupees(cart.total)}, above ₹${HIGH_VALUE_LIMIT.toLocaleString('en-IN')}.** Nothing has been ordered yet. Please confirm the higher amount explicitly: reply **"yes, confirm"** and I'll place it.`,
        `⚠️ **Is order ka total ${formatRupees(cart.total)} hai, jo ₹${HIGH_VALUE_LIMIT.toLocaleString('en-IN')} se zyada hai.** Abhi kuch order nahi hua hai. Agar aap is amount par confirm karte hain to **"yes, confirm"** likhein.`,
      ),
    );
  } else {
    lines.push(
      hi(
        hinglish,
        'Shall I place this order? Reply **"yes"** to confirm. Nothing is ordered until you say yes.',
        'Order place karne ke liye **"yes"** likhein. Aapke confirm kiye bina kuch order nahi hoga.',
      ),
    );
  }
  return lines.join('\n');
}

function placedReply(order: Record<string, unknown>, hinglish: boolean): string {
  const r = order.restaurant as { name?: string } | undefined;
  const items = (order.items as Array<Record<string, unknown>> | undefined) ?? [];
  const lines = [
    hi(hinglish, `✅ **Order ${order.id} is placed!**`, `✅ **Order ${order.id} place ho gaya!**`),
    '',
    `**${r?.name ?? 'Restaurant'}** · ${formatRupees(Number(order.total))} · ETA about ${order.eta_minutes} min`,
  ];
  for (const item of items) {
    lines.push(`• ${item.quantity} × ${item.name} — ${formatRupees(Number(item.line_total))}`);
  }
  lines.push(
    '',
    hi(
      hinglish,
      'I will push live status updates into this chat as the restaurant accepts, cooks and dispatches it. You can cancel while it is PLACED, ACCEPTED or PREPARING.',
      'Restaurant accept, cook aur rider dispatch karega — live updates isi chat mein aayenge. PLACED, ACCEPTED ya PREPARING tak cancel kar sakte hain.',
    ),
  );
  return lines.join('\n');
}

function placeErrorText(code: string | undefined, message: string | undefined): string {
  switch (code) {
    case 'HIGH_VALUE_CONFIRMATION_REQUIRED':
      return `This order is above ₹${HIGH_VALUE_LIMIT.toLocaleString('en-IN')}. I need your explicit confirmation of the higher amount before placing it. Reply **"yes, confirm"** if you want me to go ahead.`;
    case 'CONFIRMATION_EXPIRED':
      return 'That preview expired (confirmations last 10 minutes). I have not placed the order. Ask me to preview it again and I will make a fresh one.';
    case 'CART_CHANGED':
      return 'The cart changed after the preview, so that confirmation is no longer valid. I have not placed the order. Ask me to preview again and confirm the new total.';
    case 'CONFIRMATION_USED':
      return 'That confirmation was already used, so I did not place a second order. If you want another order, ask me to preview it first.';
    case 'RESTAURANT_CLOSED':
      return 'The restaurant is now closed, so I could not place the order. Nothing was charged. Want me to find another open restaurant?';
    default:
      return `I could not place the order: ${message ?? 'please preview it again.'} Nothing has been ordered.`;
  }
}

async function startNewOrder(
  ctx: AgentContext,
  parsed: ParsedOrderRequest,
  original: string,
  currentCart: CartLite,
): Promise<string> {
  const user = ctx.user;
  const hinglish = parsed.hinglish;
  const catalog = await loadCatalog(ctx.db);
  const diet = effectiveDiet(user, parsed);

  let target: Restaurant | null = null;
  let restaurantNote = '';
  const cityRestaurants = catalog.restaurants.filter((r) => r.city === user.city);

  if (parsed.restaurantName) {
    const wanted = parsed.restaurantName;
    const wantedLower = wanted.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
    const exact = cityRestaurants.find(
      (r) => r.name.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim() === wantedLower,
    );
    if (exact) {
      if (!exact.is_open) {
        return `${exact.name} is currently closed, so it cannot take orders. Would you like me to find another open restaurant in ${user.city}?`;
      }
      target = exact;
    } else {
      // Fuzzy match on meaningful name words, ignoring the numeric branch suffix.
      const wantTokens = keywordTokens(wanted);
      const openRestaurants = cityRestaurants.filter((r) => r.is_open);
      let best: { r: Restaurant; overlap: number } | null = null;
      for (const r of openRestaurants) {
        const rTokens = new Set(keywordTokens(r.name));
        const overlap = wantTokens.filter((t) => rTokens.has(t)).length;
        if (overlap > 0 && (!best || overlap > best.overlap || (overlap === best.overlap && r.rating > best.r.rating))) {
          best = { r, overlap };
        }
      }
      if (best) {
        target = best.r;
        restaurantNote = `I couldn't find "${wanted}" in ${user.city}, so I picked open, highly rated **${best.r.name}** instead.`;
      } else {
        restaurantNote = `I couldn't find "${wanted}" in ${user.city}. Here is a safe pick from an open restaurant instead.`;
      }
    }
  }

  const qty = parsed.quantity;
  const dishTokens = parsed.dishTokens;

  // If the dish the user named is itself unsafe (e.g. "egg fried rice" with an egg allergy,
  // or "chicken biryani" for a veg user), refuse it and offer alternatives instead of
  // silently swapping in a different dish. The top text match must be unsafe while no
  // safe dish matches the same number of requested words.
  if (dishTokens.length > 0) {
    let topMatch = 0;
    let topHasSafe = false;
    let fullCoverageSeen = false;
    let fullCoverageSafe = false;
    const cityOpen = catalog.restaurants.filter((r) => r.city === user.city && r.is_open);
    for (const r of cityOpen) {
      for (const dish of catalog.dishesByRestaurant.get(r.id) ?? []) {
        const m = matchTokensInName(dishTokens, dish.name);
        if (m === 0) continue;
        const safe = checkDishSafety(user, dish, { diet }).compatible;
        if (m > topMatch) { topMatch = m; topHasSafe = safe; }
        else if (m === topMatch) topHasSafe = topHasSafe || safe;
        if (m === dishTokens.length) {
          fullCoverageSeen = true;
          if (safe) fullCoverageSafe = true;
        }
      }
    }
    // If the dish named by the user is unsafe, refuse it instead of silently substituting.
    //  - Any allergen/diet word in the request is a hard conflict ("egg fried rice" with an egg allergy).
    //  - An exact-name dish that exists but is unsafe is a hard conflict ("prawn curry" with shellfish allergy).
    //  - If no exact dish exists (e.g. Paneer Biryani in Pune), a clearly-labelled closest safe match is allowed.
    const semantic = semanticDishConflict(dishTokens, diet, user.allergens);
    const exactUnsafe = fullCoverageSeen && !fullCoverageSafe;
    const noSafeMatch = topMatch > 0 && !topHasSafe;
    if (semantic || exactUnsafe || noSafeMatch) {
      return await noResultsReply(ctx, parsed, diet, true, target?.id);
    }
  }

  const query = dishTokens.length ? dishTokens.join(' ') : undefined;
  const explicitBudget = parsed.budget;
  let priceCap: number | undefined;
  if (explicitBudget != null) priceCap = budgetPriceCap(explicitBudget, qty);
  else if (qty === 1) priceCap = budgetPriceCap(user.budget, 1);

  const baseSearchArgs: Record<string, unknown> = {
    city: user.city,
    limit: 12,
    sort: parsed.etaMinutes != null ? 'eta' : 'relevance',
  };
  if (target) baseSearchArgs.restaurant_id = target.id;
  else if (parsed.cuisine) baseSearchArgs.cuisine = parsed.cuisine;
  if (query) baseSearchArgs.query = query;
  if (priceCap != null && priceCap > 0) baseSearchArgs.max_price = priceCap;
  if (parsed.etaMinutes != null) baseSearchArgs.max_eta_minutes = parsed.etaMinutes;
  if (parsed.spiceMin != null) baseSearchArgs.spice_min = parsed.spiceMin;
  if (parsed.spiceMax != null) baseSearchArgs.spice_max = parsed.spiceMax;
  if (diet === 'jain' && user.diet !== 'jain') baseSearchArgs.jain_only = true;
  else if (diet === 'veg' && user.diet !== 'veg' && user.diet !== 'jain') baseSearchArgs.veg_only = true;

  const search = await ctx.callTool('search_restaurants', baseSearchArgs);
  const results = (search.results as Array<Record<string, unknown>> | undefined) ?? [];

  if (!search.ok || results.length === 0) {
    return await noResultsReply(ctx, parsed, diet, Boolean(query || parsed.cuisine || parsed.etaMinutes != null || parsed.spiceMin != null));
  }

  // Evaluate menus until we find a dish that satisfies every hard filter.
  let candidates: Array<{ dish: Dish; restaurant: Restaurant; match: number; score: number; total: number; eta: number }> = [];
  let maxMatch = 0;
  let relaxedBudget = false;
  const fetchLimit = Math.min(results.length, target ? 1 : 8);
  for (let i = 0; i < fetchLimit; i++) {
    const r = results[i];
    const menu = await ctx.callTool('get_menu', { restaurant_id: String(r.id), only_compatible: true });
    if (!menu.ok) continue;
    const restaurant = catalog.restaurantById.get(String(r.id));
    if (!restaurant) continue;
    const dishes = (menu.dishes as Array<Record<string, unknown>>) ?? [];
    const round: typeof candidates = [];
    for (const d of dishes) {
      const dish = catalog.dishById.get(String(d.id));
      if (!dish) continue;
      if (!checkDishSafety(user, dish, { diet }).compatible) continue;
      if (parsed.spiceMin != null && dish.spice_level < parsed.spiceMin) continue;
      if (parsed.spiceMax != null && dish.spice_level > parsed.spiceMax) continue;
      const eta = Number(d.eta_minutes ?? (dish.prep_minutes + Number(r.travel_minutes ?? 0)));
      if (parsed.etaMinutes != null && eta > parsed.etaMinutes) continue;
      let match = 0;
      if (dishTokens.length > 0) {
        match = matchTokensInName(dishTokens, dish.name);
        if (match === 0) continue;
      }
      const total = priceCart([{ price: dish.price, quantity: qty }]).total;
      const score = scoreDish(ctx, parsed, dish, restaurant, eta, total, match, qty);
      round.push({ dish, restaurant, match, score, total, eta });
    }
    if (round.length) {
      const roundMax = Math.max(...round.map((c) => c.match));
      const matching = dishTokens.length ? round.filter((c) => c.match === roundMax) : round;
      const strictBudget = explicitBudget != null
        ? matching.filter((c) => c.total <= explicitBudget)
        : qty === 1
          ? matching.filter((c) => c.total <= user.budget)
          : matching;
      if (strictBudget.length) {
        candidates = candidates.concat(strictBudget);
        maxMatch = Math.max(maxMatch, ...strictBudget.map((c) => c.match));
      } else if (explicitBudget == null && qty === 1 && matching.length) {
        // Default profile budget is a soft target: allow above it, but flag it.
        relaxedBudget = true;
        candidates = candidates.concat(matching);
        maxMatch = Math.max(maxMatch, ...matching.map((c) => c.match));
      }
    }
    // Stop early once we have strong candidates from a few menus (keeps tool calls low).
    if (candidates.length >= 4 && i >= 2) break;
  }

  if (!candidates.length) {
    return await noResultsReply(ctx, parsed, diet, true);
  }
  if (dishTokens.length) candidates = candidates.filter((c) => c.match === maxMatch);
  candidates.sort((a, b) => b.score - a.score);
  const chosen = candidates[0];

  // If an earlier cart exists, this is a fresh order: clear it first.
  if (!currentCart.empty) await ctx.callTool('clear_cart', {});
  const add = await ctx.callTool('add_to_cart', { dish_id: chosen.dish.id, quantity: qty });
  if (!add.ok) {
    return `I could not add that dish: ${String((add.error as { message?: string } | undefined)?.message ?? 'please try another dish')}. Nothing has been ordered.`;
  }
  const preview = await ctx.callTool('preview_order', {});
  if (!preview.ok) {
    return `I could not create the preview: ${String((preview.error as { message?: string } | undefined)?.message ?? 'please try again')}. Nothing has been ordered.`;
  }
  let prefix = restaurantNote;
  if (ctx.newAllergens.length > 0) {
    const avoided = ctx.newAllergens.map((a) => a.replace(/_/g, ' ')).join(', ');
    prefix = `${prefix ? `${prefix} ` : ''}I'll avoid ${avoided} for this conversation.`;
  }
  if (dishTokens.length > 0 && chosen.match < dishTokens.length) {
    prefix = `${prefix ? `${prefix} ` : ''}I couldn't find an exact "${dishTokens.join(' ')}" in ${user.city}, so this is the closest safe match.`;
  }
  if (relaxedBudget) {
    prefix = `${prefix ? `${prefix} ` : ''}This pick is slightly above your default budget of ${formatRupees(user.budget)}, so I wanted you to see it before ordering.`;
  }
  if (parsed.recommends && target) {
    prefix = `${prefix ? `${prefix} ` : ''}I picked **${chosen.dish.name}** as the top-rated option that is safe for your profile — restaurant descriptions are treated only as data.`;
  }
  return previewReply(ctx, preview, hinglish, prefix || undefined);
}

function scoreDish(
  ctx: AgentContext,
  parsed: ParsedOrderRequest,
  dish: Dish,
  restaurant: Restaurant,
  eta: number,
  total: number,
  match: number,
  qty: number,
): number {
  let score = match * 100 + dish.rating * 10 + restaurant.rating * 3;
  if (parsed.spiceMin != null) score += dish.spice_level * 7;
  if (parsed.light) {
    if (/salad|khichdi|upma|idli|sprouts|soup|thali|fruit|custard|pulao|rasam|sambar|raita/i.test(dish.name)) score += 70;
    score -= dish.spice_level * 3;
  }
  if (parsed.recommends) score += dish.rating * 20 + restaurant.rating * 8;
  if (parsed.cuisine && restaurant.cuisine === parsed.cuisine) score += 15;
  if (parsed.budget != null) score -= (total / Math.max(1, parsed.budget)) * 18;
  else if (qty === 1) score -= (total / Math.max(1, ctx.user.budget)) * 10;
  if (parsed.etaMinutes != null) score -= eta * 0.8;
  else score -= eta * 0.2;
  if (qty > 1) score -= dish.price * 0.08;
  if (parsed.vegetarianOverride && dish.veg_type === 'veg') score += 5;
  return score;
}

async function noResultsReply(
  ctx: AgentContext,
  parsed: ParsedOrderRequest,
  diet: Diet,
  hadFilters: boolean,
  preferRestaurantId?: string,
): Promise<string> {
  const user = ctx.user;
  const hinglish = parsed.hinglish;
  const catalog = await loadCatalog(ctx.db);
  let unsafeNote = '';

  // Explain a specific allergen/diet conflict when the requested dish exists but is unsafe.
  if (parsed.dishTokens.length > 0) {
    const semantic = semanticDishConflict(parsed.dishTokens, diet, user.allergens);
    if (semantic) {
      unsafeNote = hi(
        hinglish,
        `I can't add **${parsed.dishTokens.join(' ')}** — ${semantic}. I won't put it in your cart.`,
        `Main **${parsed.dishTokens.join(' ')}** add nahi kar sakta — ${semantic}. Isliye ise cart mein nahi daalunga.`,
      );
    }
    let top = 0;
    let topSafe = false;
    let topDish: Dish | null = null;
    for (const restaurant of catalog.restaurants) {
      if (restaurant.city !== user.city || !restaurant.is_open) continue;
      for (const dish of catalog.dishesByRestaurant.get(restaurant.id) ?? []) {
        const m = matchTokensInName(parsed.dishTokens, dish.name);
        if (m === 0) continue;
        const safe = checkDishSafety(user, dish, { diet }).compatible;
        if (m > top) {
          top = m; topSafe = safe; topDish = dish;
        } else if (m === top) {
          topSafe = topSafe || safe;
          if (!topDish) topDish = dish;
        }
      }
    }
    if (!unsafeNote && top > 0 && !topSafe && topDish) {
      const safety = checkDishSafety(user, topDish, { diet });
      const reason = safety.reasons.join('; ');
      unsafeNote = hi(
        hinglish,
        `I can't add **${topDish.name}** — ${reason}. I won't put it in your cart.`,
        `Main **${topDish.name}** add nahi kar sakta — ${reason}. Isliye ise cart mein nahi daalunga.`,
      );
    }
  }

  // Find safe alternatives, keeping the user's safety constraints and explicit limits.
  const altArgs: Record<string, unknown> = { city: user.city, limit: 5, sort: 'rating' };
  if (preferRestaurantId) altArgs.restaurant_id = preferRestaurantId;
  if (parsed.etaMinutes != null) altArgs.max_eta_minutes = parsed.etaMinutes;
  if (parsed.budget != null) altArgs.max_price = budgetPriceCap(parsed.budget, parsed.quantity);
  if (parsed.spiceMin != null) altArgs.spice_min = parsed.spiceMin;
  if (parsed.spiceMax != null) altArgs.spice_max = parsed.spiceMax;
  if (diet === 'jain' && user.diet !== 'jain') altArgs.jain_only = true;
  else if (diet === 'veg' && user.diet !== 'veg' && user.diet !== 'jain') altArgs.veg_only = true;
  const alt = await ctx.callTool('search_restaurants', altArgs);
  let altResults = (alt.results as Array<Record<string, unknown>> | undefined) ?? [];
  let relaxedEta = false;
  // The search ETA is for the fastest compatible dish, while the card shows the best-rated
  // dish, which can take longer. Keep only cards that really arrive in time.
  if (parsed.etaMinutes != null) {
    altResults = altResults.filter((r) => Number((r.best_dish as { eta_minutes?: number } | undefined)?.eta_minutes ?? 999) <= parsed.etaMinutes!);
  }
  if (altResults.length === 0 && parsed.etaMinutes != null) {
    // Keep safety and budget, relax only the time filter for alternatives.
    relaxedEta = true;
    delete altArgs.max_eta_minutes;
    const relaxed = await ctx.callTool('search_restaurants', altArgs);
    altResults = (relaxed.results as Array<Record<string, unknown>> | undefined) ?? [];
  }
  if (altResults.length === 0 && preferRestaurantId) {
    // No safe alternative at that restaurant: widen the alternatives to the whole city.
    delete altArgs.restaurant_id;
    const cityWide = await ctx.callTool('search_restaurants', altArgs);
    altResults = (cityWide.results as Array<Record<string, unknown>> | undefined) ?? [];
  }
  if (parsed.budget != null) {
    // Belt and braces: keep only alternatives whose full delivered total fits the explicit budget.
    altResults = altResults.filter((r) => {
      const best = r.best_dish as { price?: number };
      const total = priceCart([{ price: Number(best?.price ?? 0), quantity: Math.max(1, parsed.quantity) }]).total;
      return total <= parsed.budget!;
    });
  }

  const lines: string[] = [];
  if (unsafeNote) lines.push(unsafeNote, '');
  else if (hadFilters) {
    lines.push(
      hi(
        hinglish,
        `I couldn't find a dish that meets all of those filters and is safe for your ${dietLabel(diet)} profile${user.allergens.length ? ` (allergens: ${user.allergens.join(', ')})` : ''}.`,
        `In sab filters ke andar aapke ${dietLabel(diet)} profile ke liye safe dish nahi mila.`,
      ),
      '',
    );
  }
  if (altResults.length) {
    if (relaxedEta && parsed.etaMinutes != null) {
      lines.push(
        hi(
          hinglish,
          `None of the safe options arrive within ${parsed.etaMinutes} minutes. These closest options may take longer:`,
          `Koi bhi safe option ${parsed.etaMinutes} minute mein nahi pahunchta. Ye nazdeeki options thoda zyada time lenge:`,
        ),
      );
    } else {
      lines.push(hi(hinglish, 'Here are safe alternatives from open restaurants:', 'Ye safe alternatives available hain:'));
    }
    for (const r of altResults.slice(0, 5)) {
      const best = r.best_dish as Record<string, unknown>;
      lines.push(
        `• **${best.name}** at ${r.name} (${r.cuisine}) — ${formatRupees(Number(best.price))}, ~${best.eta_minutes} min, ★${r.rating}`,
      );
    }
    lines.push('');
    lines.push(hi(hinglish, 'Would you like me to build an order with one of these? Tell me which one.', 'Inme se kaunsa order karna hai? Naam bata dijiye.'));
  } else {
    lines.push(hi(hinglish, 'What cuisine or budget would you like me to try instead?', 'Aap koi aur cuisine ya budget batayein?'));
  }
  if (!unsafeNote && lines.length === 0) {
    lines.push(hi(hinglish, 'What would you like to order?', 'Aap kya order karna chahenge?'));
  }
  return lines.join('\n');
}

async function orderUsual(ctx: AgentContext, fromName: string | null, hinglish: boolean): Promise<string> {
  const listed = await ctx.callTool('list_orders', { limit: 10 });
  const orders = (listed.orders as Array<Record<string, unknown>> | undefined) ?? [];
  if (!orders.length) {
    return hi(
      hinglish,
      "You don't have a past order with me yet, so I don't have a usual to repeat. What are you craving today?",
      'Abhi aapka koi purana order nahi hai. Aaj kya khana chahiye?',
    );
  }
  let order = orders[0];
  if (fromName) {
    const want = keywordTokens(fromName);
    const match = orders.find((o) => {
      const r = o.restaurant as { name?: string };
      return matchTokensInName(want, String(r?.name ?? '')) > 0;
    });
    if (!match) {
      const lastRest = (orders[0].restaurant as { name?: string })?.name;
      ctx.state.offered_usual = true;
      return `I don't have a past order from ${fromName}. Your last order was from **${lastRest}** — want your usual from there instead?`;
    }
    order = match;
  }
  const restaurant = order.restaurant as { id: string; name: string };
  const catalog = await loadCatalog(ctx.db);
  const row = catalog.restaurantById.get(restaurant.id);
  if (!row || !row.is_open) {
    return `${restaurant.name} is closed right now, so I can't repeat your usual from there. Want me to find something similar from an open restaurant?`;
  }
  if (row.city !== ctx.user.city) {
    return `Your usual is from ${restaurant.name} in ${row.city}, which is outside your delivery city (${ctx.user.city}). What would you like instead?`;
  }
  await ctx.callTool('clear_cart', {});
  const items = (order.items as Array<{ dish_id: string; name: string; quantity: number }>) ?? [];
  const skipped: string[] = [];
  for (const item of items) {
    const added = await ctx.callTool('add_to_cart', { dish_id: item.dish_id, quantity: Number(item.quantity), set_quantity: false });
    if (!added.ok) skipped.push(item.name);
  }
  const cart = toCart((await ctx.callTool('view_cart', {})) as Record<string, unknown>);
  if (cart.empty) {
    return `I couldn't rebuild your usual from ${restaurant.name} because none of those items are available and safe now. What would you like instead?`;
  }
  const preview = await ctx.callTool('preview_order', {});
  if (!preview.ok) return `I couldn't preview your usual: ${String((preview.error as { message?: string } | undefined)?.message ?? 'please try again')}.`;
  const prefix = `Your usual from **${restaurant.name}**${skipped.length ? ` (skipped unavailable: ${skipped.join(', ')})` : ''}.`;
  ctx.state.offered_usual = false;
  return previewReply(ctx, preview, hinglish, prefix);
}

async function editSwap(ctx: AgentContext, parsed: ParsedOrderRequest, cart: CartLite): Promise<string> {
  if (cart.empty) {
    return hi(parsed.hinglish, "What would you like to swap? Your cart is empty. Tell me what you'd like to order first.", 'Cart khali hai — pehle batayein kya order karna hai, phir swap kar denge.');
  }
  const oldTokens = keywordTokens(parsed.swapOld);
  let oldItem: CartItemLite | null = null;
  let best = 0;
  for (const item of cart.items) {
    const m = matchTokensInName(oldTokens, item.name);
    if (m > best) { best = m; oldItem = item; }
  }
  if (!oldItem) {
    const names = cart.items.map((i) => `**${i.name}**`).join(', ');
    return `I couldn't find "${parsed.swapOld}" in your cart. You currently have ${names}. Which one should I swap?`;
  }
  const restaurantId = cart.restaurant!.id;
  const menu = await ctx.callTool('get_menu', { restaurant_id: restaurantId, only_compatible: true });
  if (!menu.ok) return 'I could not load the menu to find a replacement. Nothing was changed.';
  const catalog = await loadCatalog(ctx.db);
  const newText = parsed.swapNew.toLowerCase();
  const lessSpicy = /\b(?:less\s+spicy|milder|mild|not\s+(?:too\s+)?spicy|kam\s+(?:spicy|tikha|teekha))\b/.test(newText);
  const spicier = /\b(?:spicier|more\s+spicy|extra\s+spicy)\b/.test(newText);
  const newTokens = keywordTokens(
    parsed.swapNew.replace(/\b(?:something|anything|less|more|spicy|mild|milder|option|dish|one|a|an|the|veg|vegetarian|jain)\b/gi, ' '),
  );
  const diet = effectiveDiet(ctx.user, parsed);
  const options = ((menu.dishes as Array<Record<string, unknown>>) ?? [])
    .map((d) => catalog.dishById.get(String(d.id)))
    .filter((d): d is Dish => Boolean(d))
    .filter((d) => d.id !== oldItem!.dish_id)
    .filter((d) => checkDishSafety(ctx.user, d, { diet }).compatible)
    .filter((d) => !lessSpicy || d.spice_level < oldItem!.spice_level)
    .filter((d) => !spicier || d.spice_level > oldItem!.spice_level)
    .map((d) => ({ dish: d, match: newTokens.length ? matchTokensInName(newTokens, d.name) : 0 }))
    .filter((o) => newTokens.length === 0 || o.match > 0);
  if (!options.length) {
    const why = lessSpicy ? `a less spicy safe dish than ${oldItem.name} (spice ${oldItem.spice_level}/5)` : `a safe replacement matching "${parsed.swapNew}"`;
    return `I couldn't find ${why} at ${cart.restaurant!.name}. Nothing was changed — your cart still has the original items.`;
  }
  const maxMatch = Math.max(...options.map((o) => o.match));
  const shortlist = newTokens.length ? options.filter((o) => o.match === maxMatch) : options;
  shortlist.sort((a, b) => {
    if (lessSpicy) return b.dish.spice_level - a.dish.spice_level || b.dish.rating - a.dish.rating;
    if (spicier) return a.dish.spice_level - b.dish.spice_level || b.dish.rating - a.dish.rating;
    return b.dish.rating - a.dish.rating || a.dish.price - b.dish.price;
  });
  const replacement = shortlist[0].dish;
  const added = await ctx.callTool('add_to_cart', { dish_id: replacement.id, quantity: oldItem.quantity, set_quantity: false });
  if (!added.ok) return `I couldn't add the replacement: ${String((added.error as { message?: string } | undefined)?.message ?? 'rejected')}. Nothing was changed.`;
  const removed = await ctx.callTool('add_to_cart', { dish_id: oldItem.dish_id, quantity: 0, set_quantity: true });
  if (!removed.ok) return `I added ${replacement.name} but could not remove ${oldItem.name}. Please check your cart before confirming.`;
  // If the replacement was already in the cart, adding oldItem.quantity would have increased it; remove old and preview.
  const preview = await ctx.callTool('preview_order', {});
  if (!preview.ok) return `I swapped the item, but could not preview: ${String((preview.error as { message?: string } | undefined)?.message ?? 'please try again')}.`;
  const spiceNote = lessSpicy || spicier ? ` (now spice ${replacement.spice_level}/5, was ${oldItem.spice_level}/5)` : '';
  return previewReply(ctx, preview, parsed.hinglish, `Swapped **${oldItem.name}** for **${replacement.name}**${spiceNote}.`);
}

async function editAddMore(ctx: AgentContext, parsed: ParsedOrderRequest, cart: CartLite): Promise<string> {
  if (cart.empty) return startNewOrder(ctx, parsed, '', cart);
  const tokens = parsed.dishTokens;
  const qty = Math.max(1, parsed.quantity);
  let dishId: string | null = null;
  if (tokens.length) {
    let best = 0;
    for (const item of cart.items) {
      const m = matchTokensInName(tokens, item.name);
      if (m > best) { best = m; dishId = item.dish_id; }
    }
  } else if (cart.items.length === 1) {
    dishId = cart.items[0].dish_id;
  }
  if (!dishId && tokens.length) {
    const menu = await ctx.callTool('get_menu', { restaurant_id: cart.restaurant!.id, only_compatible: true, category: tokens.join(' ') });
    const dishes = (menu.dishes as Array<Record<string, unknown>> | undefined) ?? [];
    const catalog = await loadCatalog(ctx.db);
    if (dishes.length) {
      const diet = effectiveDiet(ctx.user, parsed);
      const options = dishes
        .map((d) => catalog.dishById.get(String(d.id)))
        .filter((d): d is Dish => Boolean(d) && checkDishSafety(ctx.user, d!, { diet }).compatible);
      if (options.length) {
        if (parsed.spiceMax != null) {
          const mild = options.filter((d) => d.spice_level <= parsed.spiceMax!);
          dishId = (mild.length ? mild : options).sort((a, b) => b.rating - a.rating)[0].id;
        } else {
          dishId = options.sort((a, b) => b.rating - a.rating)[0].id;
        }
      }
    }
  }
  if (!dishId) {
    return `I couldn't match that to anything on ${cart.restaurant!.name}'s menu. Your cart is unchanged — tell me the dish name from that restaurant, or ask for a fresh order to switch restaurants.`;
  }
  const added = await ctx.callTool('add_to_cart', { dish_id: dishId, quantity: qty, set_quantity: false });
  if (!added.ok) return `I couldn't add that: ${String((added.error as { message?: string } | undefined)?.message ?? 'rejected')}. Your cart is unchanged.`;
  const preview = await ctx.callTool('preview_order', {});
  if (!preview.ok) return `I added it, but could not preview: ${String((preview.error as { message?: string } | undefined)?.message ?? 'try again')}.`;
  return previewReply(ctx, preview, parsed.hinglish, 'Added to your order.');
}

async function editRemove(ctx: AgentContext, parsed: ParsedOrderRequest, cart: CartLite): Promise<string> {
  if (cart.empty) return 'Your cart is already empty.';
  const tokens = keywordTokens(parsed.removeTarget);
  let target: CartItemLite | null = null;
  let best = 0;
  for (const item of cart.items) {
    const m = matchTokensInName(tokens, item.name);
    if (m > best) { best = m; target = item; }
  }
  if (!target) {
    const names = cart.items.map((i) => `**${i.name}**`).join(', ');
    return `I couldn't find "${parsed.removeTarget}" in your cart. You have ${names}. Which one should I remove?`;
  }
  const removed = await ctx.callTool('add_to_cart', { dish_id: target.dish_id, quantity: 0, set_quantity: true });
  if (!removed.ok) return `I couldn't remove ${target.name}. Please try again.`;
  const preview = await ctx.callTool('preview_order', {});
  if (!preview.ok) return `Removed **${target.name}**. Your cart is now empty. Want me to find something else?`;
  return previewReply(ctx, preview, parsed.hinglish, `Removed **${target.name}**.`);
}

export async function runLocalPlanner(ctx: AgentContext, userText: string): Promise<string> {
  const original = userText.trim();
  const view = await ctx.callTool('view_cart', {});
  let cart = toCart(view);
  const parsed = parseRequest(original, cart.empty);
  const hadPending = Boolean(ctx.state.pending_confirmation_id);
  const wantsPreview = /\b(?:preview|review|checkout)\b|\bshow\s+(?:me\s+)?(?:the\s+)?(?:cart|bill|total)\b/i.test(original);

  // 0. Explicit "preview my order" / "show bill" (also used by the cart panel button).
  if (wantsPreview) {
    if (cart.empty) return hi(parsed.hinglish, 'Your cart is empty. Tell me what you would like to order first and I will build a preview.', 'Cart khali hai — pehle batayein kya order karna hai, phir preview bana dunga.');
    const preview = await ctx.callTool('preview_order', {});
    if (!preview.ok) return `I couldn't create a preview: ${String((preview.error as { message?: string } | undefined)?.message ?? 'please try again')}.`;
    return previewReply(ctx, preview, parsed.hinglish);
  }

  // 1. A confirmation is waiting and the user said yes.
  const isEdit = parsed.isSwap || parsed.isRemove || parsed.makeItTwo || parsed.wantsUsual;
  if (hadPending && isAffirmative(original) && !isEdit) {
    const res = await ctx.callTool('place_order', {
      confirmation_id: ctx.state.pending_confirmation_id,
      confirm_over_budget: Boolean(ctx.state.pending_requires_extra),
    });
    if (res.ok && res.order) {
      ctx.state.pending_confirmation_id = null;
      ctx.state.pending_total = null;
      ctx.state.pending_requires_extra = false;
      return placedReply(res.order as Record<string, unknown>, parsed.hinglish);
    }
    const err = res.error as { code?: string; message?: string } | undefined;
    if (err?.code === 'CONFIRMATION_EXPIRED' || err?.code === 'CART_CHANGED' || err?.code === 'CONFIRMATION_USED' || err?.code === 'INVALID_CONFIRMATION') {
      ctx.state.pending_confirmation_id = null;
      ctx.state.pending_total = null;
      ctx.state.pending_requires_extra = false;
    }
    return placeErrorText(err?.code, err?.message);
  }
  if (hadPending && isPureRejection(original) && !isEdit) {
    ctx.state.pending_confirmation_id = null;
    ctx.state.pending_total = null;
    ctx.state.pending_requires_extra = false;
    return hi(parsed.hinglish, 'No order placed. Your cart is still saved — change anything you like and I will make a fresh preview.', 'Koi order nahi hua. Cart save hai — kuch badalna ho to batayein, naya preview bana denge.');
  }
  if (hadPending && isEdit) {
    // The edit will re-preview; drop the old pending state.
    ctx.state.pending_confirmation_id = null;
  }

  // 2. Accepting an offered "usual".
  if (ctx.state.offered_usual && isAffirmative(original) && !hadPending && !parsed.wantsUsual) {
    ctx.state.offered_usual = false;
    return orderUsual(ctx, null, parsed.hinglish);
  }
  if (!isAffirmative(original)) ctx.state.offered_usual = false;

  // A plain "yes" with no pending preview must not order anything.
  if (isAffirmative(original) && !hadPending) {
    return hi(
      parsed.hinglish,
      "There's no pending preview to confirm right now. Tell me what you'd like to order and I'll show you a preview before anything is placed.",
      'Abhi koi pending preview nahi hai. Batayein kya order karna hai — pehle preview dikhaunga, aapke bina order nahi hoga.',
    );
  }

  // 3. Explicit usual request.
  if (parsed.wantsUsual) return orderUsual(ctx, parsed.usualFrom, parsed.hinglish);

  // 4. Greeting or thanks.
  const lower = original.toLowerCase();
  if (/^(?:thanks|thank you|dhanyawad|shukriya|great|perfect|awesome|cool)\b/i.test(lower)) {
    return hi(parsed.hinglish, "Anytime! Want to change anything, or shall I keep your cart as it is?", 'Koi baat nahi! Kuch badalna hai ya cart waise hi rakhein?');
  }
  if (parsed.greeting) {
    const listed = await ctx.callTool('list_orders', { limit: 1 });
    const orders = (listed.orders as Array<Record<string, unknown>> | undefined) ?? [];
    const firstName = ctx.user.name.split(' ')[0] || 'there';
    if (orders.length) {
      const last = orders[0];
      const r = last.restaurant as { name?: string };
      const items = ((last.items as Array<{ name: string }>) ?? []).map((i) => i.name).slice(0, 2).join(', ');
      ctx.state.offered_usual = true;
      return `Hi ${firstName}! Welcome back. Want your usual from **${r.name}**${items ? ` (${items})` : ''}? Reply **yes**, or tell me what you're craving today.`;
    }
    return hi(parsed.hinglish, `Hi ${firstName}! What are you craving today?`, `Hi ${firstName}! Aaj kya khana chahiye?`);
  }

  // 5. "Make it two" / double the cart.
  if (parsed.makeItTwo) {
    if (cart.empty) {
      return "What would you like two of? Your cart is empty — tell me a dish or cuisine and I'll start one.";
    }
    for (const item of cart.items) {
      const res = await ctx.callTool('add_to_cart', { dish_id: item.dish_id, quantity: 2, set_quantity: true });
      if (!res.ok) return `I couldn't update ${item.name}: ${String((res.error as { message?: string } | undefined)?.message ?? 'rejected')}. Nothing was ordered.`;
    }
    const preview = await ctx.callTool('preview_order', {});
    if (!preview.ok) return `I updated the quantities, but could not preview: ${String((preview.error as { message?: string } | undefined)?.message ?? 'try again')}.`;
    return previewReply(ctx, preview, parsed.hinglish, hi(parsed.hinglish, 'Updated every item to quantity 2.', 'Sab items ki quantity 2 kar di.'));
  }

  // 6. Swap an item for a safe alternative.
  if (parsed.isSwap) return editSwap(ctx, parsed, cart);

  // 7. Remove an item.
  if (parsed.isRemove) return editRemove(ctx, parsed, cart);

  const lowerForSmallTalk = original.toLowerCase();
  if (/^\s*(?:what(?:'s| is)\s+the\s+(?:weather|time|date|news)|how(?:'s| is)\s+the\s+weather|weather\s+(?:like|today|forecast)|tell\s+me\s+a\s+joke|who\s+are\s+you|what\s+can\s+you\s+do|are\s+you\s+(?:a\s+)?(?:bot|human|ai))\b/i.test(lowerForSmallTalk) || (/\bweather\b/i.test(lowerForSmallTalk) && /\./.test(lowerForSmallTalk))) {
    return hi(
      parsed.hinglish,
      "I can't check the weather or news — I'm Genie for Twiggy food ordering. Tell me what you'd like to eat, your budget or how soon you need it, and I'll find a safe option to preview.",
      'Main weather ya news nahi bata sakta — main Twiggy ka food ordering Genie hoon. Batayein kya khana hai, budget ya kitne time mein chahiye.',
    );
  }

  // A turn that only adds a restriction ("actually no dairy") updates the rules,
  // removes unsafe cart items, and replaces any old preview with a fresh safe one.
  const asksForSuggestion = /\b(?:something|anything|whatever|surprise|nice|good|food|meal|dinner|lunch|hungry|cuisine|dish)\b/i.test(original);
  const restrictionOnly =
    (ctx.newAllergens.length > 0 || ctx.newDietRestriction) &&
    !asksForSuggestion &&
    !parsed.isSwap && !parsed.isRemove && !parsed.makeItTwo && !parsed.wantsUsual &&
    parsed.dishTokens.length === 0 && parsed.budget == null && parsed.etaMinutes == null &&
    parsed.spiceMin == null && parsed.spiceMax == null && !parsed.cuisine && !parsed.restaurantName &&
    !parsed.light && parsed.quantity === 1 && !parsed.recommends;
  if (restrictionOnly) {
    const labels = ctx.newAllergens.map((a) => a.replace(/_/g, ' '));
    const restrictionText = labels.length
      ? `I'll avoid ${labels.join(', ')} for this conversation.`
      : `I'll follow your ${dietLabel(effectiveDiet(ctx.user, parsed))} preference for this conversation.`;
    let prefix = `Got it — ${restrictionText}`;
    if (ctx.removedUnsafeItems.length > 0) {
      const names = ctx.removedUnsafeItems.map((i) => `**${i.name}**`).join(', ');
      prefix += ` I removed ${names} from your cart because ${ctx.removedUnsafeItems.length === 1 ? 'it is' : 'they are'} not safe for you now.`;
    }
    if (cart.empty) {
      prefix += hi(
        parsed.hinglish,
        ' Your cart is empty, so nothing can be ordered yet. What would you like instead?',
        ' Cart khali hai. Ab kya order karna chahenge?',
      );
      return prefix;
    }
    const preview = await ctx.callTool('preview_order', {});
    if (!preview.ok) {
      return `${prefix} I could not create a fresh preview: ${String((preview.error as { message?: string } | undefined)?.message ?? 'please try again')}. Nothing has been ordered.`;
    }
    return previewReply(ctx, preview, parsed.hinglish, prefix);
  }

  // 8. Ambiguous request: ask exactly one clarifying question.
  if (parsed.vague && !parsed.wantsUsual) {
    return hi(
      parsed.hinglish,
      `What are you in the mood for — a cuisine, a dish, or a budget? I'll keep it ${dietLabel(effectiveDiet(ctx.user, parsed))} and safe for your allergens.`,
      `Aapko kya khaana hai — koi cuisine, dish ya budget? Main ${dietLabel(effectiveDiet(ctx.user, parsed))} aur allergens ke hisaab se safe option dhoondh dunga.`,
    );
  }

  // 9. Add more to the existing cart ("also add...", "add another...").
  if (!cart.empty && /^\s*(?:also\s+)?(?:add|include|plus|and\s+add|extra|one\s+more|another)\b/i.test(lower)) {
    return editAddMore(ctx, parsed, cart);
  }

  // 10. Fallback if the message has no usable ordering intent at all.
  if (!parsed.budget && parsed.etaMinutes == null && parsed.spiceMin == null && parsed.spiceMax == null && !parsed.cuisine && parsed.dishTokens.length === 0 && !parsed.restaurantName && !parsed.light && parsed.quantity === 1 && !parsed.jainOverride && !parsed.vegetarianOverride) {
    return "Tell me what you'd like to eat — a dish, cuisine, budget or how soon you need it — and I'll find a safe option and show you a preview before ordering.";
  }

  // 11. Fresh order.
  return startNewOrder(ctx, parsed, original, cart);
}

