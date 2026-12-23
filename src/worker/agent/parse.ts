import { keywordTokens, stemToken, tokenize } from '../catalog';
import type { Allergen } from '../../shared/core';

export interface ParsedOrderRequest {
  budget: number | null;
  allergens: Allergen[];
  etaMinutes: number | null;
  spiceMin: number | null;
  spiceMax: number | null;
  quantity: number;
  forTwo: boolean;
  cuisine: string | null;
  dishTokens: string[];
  restaurantName: string | null;
  light: boolean;
  vegetarianOverride: boolean;
  jainOverride: boolean;
  recommends: boolean;
  hinglish: boolean;
  wantsUsual: boolean;
  usualFrom: string | null;
  isSwap: boolean;
  swapOld: string;
  swapNew: string;
  isRemove: boolean;
  removeTarget: string;
  makeItTwo: boolean;
  vague: boolean;
  greeting: boolean;
}

const CUISINE_PATTERNS: Array<{ cuisine: string; re: RegExp }> = [
  { cuisine: 'South Indian', re: /\b(?:south[\s-]*indian|dosa|idli|vada|upma|uttapam|rasam|sambar)\b/i },
  { cuisine: 'Chinese', re: /\b(?:chinese|indo[\s-]*chinese|hakka|manchurian|schezwan|noodles?|kung[\s-]*pao)\b/i },
  { cuisine: 'Street Food', re: /\b(?:street[\s-]*food|chaat|pani[\s-]*puri|bhel|vada[\s-]*pav|dabeli|pav[\s-]*bhaji)\b/i },
  { cuisine: 'Healthy', re: /\b(?:healthy|salads?|diet[\s-]*food|quinoa|millet)\b/i },
  { cuisine: 'North Indian', re: /\b(?:north[\s-]*indian|paneer[\s-]*tikka|dal[\s-]*makhani|butter[\s-]*chicken|naan|roti)\b/i },
  { cuisine: 'Seafood', re: /\b(?:seafood|fish[\s-]*curry|fish[\s-]*fry)\b/i },
  { cuisine: 'Desserts', re: /\b(?:desserts?|sweets?|mithai|gulab[\s-]*jamun|rasmalai|brownie|custard|chikki)\b/i },
];

const EXTRA_STOP = new Set([
  'chinese', 'indian', 'south', 'north', 'street', 'healthy', 'seafood', 'dessert', 'desserts', 'food', 'cuisine',
  'light', 'lighter', 'lunch', 'dinner', 'breakfast', 'meal', 'dish', 'meal', 'some', 'something', 'anything',
  'arrive', 'arrives', 'arriving', 'deliver', 'delivered', 'delivering', 'delivery', 'reach', 'reaches', 'eta', 'within', 'minute', 'minutes', 'mins',
  'recommend', 'recommendation', 'suggest', 'surprise', 'whatever', 'nice', 'good', 'great', 'best', 'yummy', 'tasty',
  'jain', 'veg', 'vegetarian', 'vegan', 'nonveg', 'eggetarian', 'eggitarian',
  // Hinglish filler words (roman Hindi) that are not dish names
  'mujhe', 'muje', 'kuch', 'koi', 'bhi', 'chahiye', 'chahiye', 'chaiye', 'karo', 'kijiye', 'kijie', 'bhejo',
  'wala', 'wali', 'khana', 'khaana', 'acha', 'accha', 'jaldi', 'kar', 'de', 'do', 'dedo', 'yaar', 'bhai', 'ek',
  'zyada', 'bahut', 'thoda', 'paisa', 'kam', 'kuchh', 'ka', 'ki', 'ke', 'se', 'mein', 'me', 'par', 'ho', 'hai', 'hain',
  'actually', 'wait', 'sorry', 'instead', 'forget', 'scratch', 'nevermind', 'never', 'mind', 'ok', 'okay', 'also', 'just', 'only', 'really',
  'what', 'whats', 'how', 'why', 'who', 'when', 'where', 'like', 'weather', 'temperature', 'forecast', 'news', 'joke', 'song', 'movie', 'cricket', 'match',
]);

/** Ingredient and allergen words that should become restrictions when the user negates them. */
const ALLERGEN_TERM_ENTRIES: Array<[string, Allergen]> = [
  ['peanuts', 'peanut'], ['peanut', 'peanut'], ['groundnuts', 'peanut'], ['groundnut', 'peanut'], ['mungfali', 'peanut'],
  ['tree nuts', 'tree_nut'], ['tree nut', 'tree_nut'], ['treenuts', 'tree_nut'], ['treenut', 'tree_nut'],
  ['almonds', 'tree_nut'], ['almond', 'tree_nut'], ['cashews', 'tree_nut'], ['cashew', 'tree_nut'], ['pistachios', 'tree_nut'], ['pistachio', 'tree_nut'], ['walnuts', 'tree_nut'], ['walnut', 'tree_nut'], ['nuts', 'tree_nut'], ['nut', 'tree_nut'],
  ['dairy', 'dairy'], ['milk', 'dairy'], ['paneer', 'dairy'], ['cheese', 'dairy'], ['butter', 'dairy'], ['cream', 'dairy'], ['curd', 'dairy'], ['yogurt', 'dairy'], ['yoghurt', 'dairy'], ['ghee', 'dairy'], ['malai', 'dairy'], ['rasmalai', 'dairy'], ['custard', 'dairy'], ['milkshake', 'dairy'],
  ['gluten', 'gluten'], ['wheat', 'gluten'], ['maida', 'gluten'], ['bread', 'gluten'], ['naan', 'gluten'], ['roti', 'gluten'], ['paratha', 'gluten'], ['pasta', 'gluten'], ['noodles', 'gluten'], ['noodle', 'gluten'],
  ['soy', 'soy'], ['soya', 'soy'], ['tofu', 'soy'],
  ['eggs', 'egg'], ['egg', 'egg'], ['omelette', 'egg'], ['omelet', 'egg'], ['mayonnaise', 'egg'], ['mayo', 'egg'],
  ['shellfish', 'shellfish'], ['prawns', 'shellfish'], ['prawn', 'shellfish'], ['shrimps', 'shellfish'], ['shrimp', 'shellfish'], ['crabs', 'shellfish'], ['crab', 'shellfish'], ['lobsters', 'shellfish'], ['lobster', 'shellfish'],
];
const ALLERGEN_TERM_LOOKUP: Record<string, Allergen> = Object.fromEntries(ALLERGEN_TERM_ENTRIES.map(([term, allergen]) => [term, allergen]));
const ALLERGEN_TERMS_SRC = [...new Set(ALLERGEN_TERM_ENTRIES.map(([term]) => term))]
  .sort((a, b) => b.length - a.length)
  .map((term) => term.replace(/\s+/g, '\\s+'))
  .join('|');
const ALLERGEN_PREFIX_TRIGGER = /\b(?:no|without|avoid(?:ing)?|skip|exclude|free\s+(?:of|from)|don'?t\s+(?:want|eat|add|include|order|use)|do\s+not\s+(?:want|eat|add|include|order|use)|can'?t\s+(?:have|eat)|cannot\s+(?:have|eat)|allergic\s+to|allergy\s+to|intolerant\s+to|no\s+added|bina|binaa|bagair)\s+(?:any\s+|kuch\s+|koi\s+)?$/;
const ALLERGEN_POST_TRIGGER = /^(?:\s*[- ]?\s*free\b|\s+allerg(?:y|ies|ic)\b|\s+intolerance\b|\s+se\s+(?:allergy|allergic|intolerance|problem|dikkat|pareshani)\b|\s+(?:ke\s+)?bina\b|\s+(?:nahi|nahin|nai|mat|band)\b|\s+allergy\s+hai\b)/;
const NEGATED_ALLERGEN_RE = new RegExp(
  `\\b(?:no|without|avoid(?:ing)?|skip|exclude|free\\s+(?:of|from)|don'?t\\s+(?:want|eat|add|include|order|use)|do\\s+not\\s+(?:want|eat|add|include|order|use)|can'?t\\s+(?:have|eat)|cannot\\s+(?:have|eat)|allergic\\s+to|allergy\\s+to|intolerant\\s+to|no\\s+added|bina|binaa|bagair)\\s+(?:any\\s+|kuch\\s+|koi\\s+)?(?:${ALLERGEN_TERMS_SRC})\\b`,
  'gi',
);
const ALLERGEN_SUFFIX_RE = new RegExp(
  `\\b(?:${ALLERGEN_TERMS_SRC})\\s*(?:[- ]?\\s*free\\b|allerg(?:y|ies|ic)\\b|intolerance\\b|se\\s+(?:allergy|allergic|intolerance|problem|dikkat|pareshani)\\b|(?:ke\\s+)?bina\\b|(?:nahi(?:n)?|nai|mat|band)\\b(?:\\s+(?:chahiye|chaiye|khana|khaana|lena))?|allergy\\s+hai\\b)`,
  'gi',
);
const DIET_DECLARATION_RE = /\b(?:i\s+am|i'?m|hi\s+am|main|hum)\s+(?:a\s+)?(?:pure\s+)?(?:veg(?:etarian)?|jain|non[\s-]*veg(?:etarian)?|eggetarian)\b/gi;

/**
 * Find allergens the user restricts in this message, in English or Hinglish.
 * Examples: "no peanuts", "peanut nahi", "actually no dairy", "mujhe peanut se allergy hai", "dairy-free".
 * A restriction word alone ("no, make it two") does not match: the allergen term must be next to a trigger.
 */
export function extractAllergens(text: string): Allergen[] {
  const lower = String(text ?? '').toLowerCase();
  if (!lower) return [];
  const found = new Set<Allergen>();
  const termRe = new RegExp(`\\b(?:${ALLERGEN_TERMS_SRC})\\b`, 'gi');
  let match: RegExpExecArray | null;
  let listRestricted = false;
  let lastEnd = -1;
  while ((match = termRe.exec(lower)) !== null) {
    const term = match[0].toLowerCase().replace(/\s+/g, ' ');
    const allergen = ALLERGEN_TERM_LOOKUP[term];
    if (!allergen) continue;
    const idx = match.index;
    const end = idx + match[0].length;
    const before = lower.slice(Math.max(0, idx - 64), idx);
    const after = lower.slice(end, end + 36);
    let restricted = false;
    const prefix = before.match(ALLERGEN_PREFIX_TRIGGER);
    if (prefix) {
      const beforeTrigger = before.slice(0, before.length - prefix[0].length);
      // "I am not allergic to peanuts" is not a restriction.
      if (!/(?:\bnot|\bnahi|\bna)\s*$/.test(beforeTrigger)) restricted = true;
    }
    if (!restricted && ALLERGEN_POST_TRIGGER.test(after)) restricted = true;
    // Lists after a restriction: "no tree nuts or shellfish", "without dairy, soy and egg".
    if (!restricted && listRestricted && lastEnd >= 0) {
      const gap = lower.slice(lastEnd, idx);
      if (/^\s*(?:(?:,|&|\/|\bor\b|\band\b|\bnor\b)\s*)+$/i.test(gap)) restricted = true;
    }
    if (restricted) {
      found.add(allergen);
      listRestricted = true;
      lastEnd = end;
    } else {
      listRestricted = false;
      lastEnd = -1;
    }
  }
  return [...found].sort();
}

export function stripRestaurantClause(original: string): string {
  return original
    .replace(/\b(?:from|at)\s+([A-Z][\w'&.-]*(?:\s+(?:[A-Z0-9][\w'&.-]*|\d+)){0,4})/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractRestaurantName(original: string): string | null {
  // Case-sensitive capitalised name after "from"/"at": "from Spice House 7", "from Meghana's".
  const caps = original.match(/\b(?:from|at)\s+([A-Z][\w'&.-]*(?:\s+(?:[A-Z0-9][\w'&.-]*|\d+)){0,4})/);
  if (caps?.[1]) return caps[1].replace(/[,.?!]+$/, '').trim();
  const loose = original.match(/\b(?:from|at)\s+([a-z][\w'&.-]*(?:\s+[a-z0-9][\w'&.-]*){0,3}?)(?=\s+(?:whatever|they|their|please|and|under|below|with|for)\b|[,.?!]|$)/i);
  if (loose?.[1]) {
    const candidate = loose[1].trim();
    if (!/^(home|work|office|here|there|now|today|me|my|the)$/i.test(candidate)) return candidate;
  }
  return null;
}

export function isAffirmative(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/[!.?]+$/g, '');
  if (!t) return false;
  if (/\b(?:no|not|don'?t|wait|cancel|change|remove|stop|nahi|na)\b/.test(t)) return false;
  return /^(?:yes+|yep|yeah|yup|ok(?:ay)?|sure|confirm(?:ed)?|place(?: it| the order)?|order it|go ahead|do it|sounds good|looks good|proceed|haan?|haa|han|theek hai|thik hai|chal(?:o)?|karo|bilkul|done)\b/i.test(t);
}

export function isPureRejection(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/[\s!.?]+$/g, '');
  // Only a plain refusal. "no, make it two instead" is an edit, not a rejection.
  return /^(?:no+|nope|nahi?|na|not now|wait|cancel(?: it)?|don'?t|stop|mat karo|ruko)(?:[\s,]+(?:thanks?|thank you|for now))?$/.test(t);
}

export function parseBudget(text: string): number | null {
  const t = text.toLowerCase().replace(/,/g, '');
  const patterns = [
    /(?:under|below|less\s+than|within|upto|up\s+to|max(?:imum)?|budget(?:\s+of|\s+is|\s*:)?|<=?)\s*(?:rs\.?|inr|₹)?\s*(\d{2,5})(?!\s*(?:min|mins|minutes?|km|%))/,
    /(?:rs\.?|inr|₹)\s*(\d{2,5})(?!\s*(?:min|mins|minutes?|km|%))/,
    /(\d{2,5})\s*(?:rs\.?|rupees?|inr)\b/,
    /(\d{2,5})\s*(?:ke\s+andar|se\s+kam|tak|mein|me)\b/,
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (m) {
      const n = Number(m[1]);
      if (n >= 20 && n <= 100000) return n;
    }
  }
  return null;
}

export function parseEta(text: string): number | null {
  const t = text.toLowerCase();
  const patterns = [
    /(?:arrives?|arriving|deliver(?:ed|y)?|eta|reach(?:es)?|get\s+here|within|in)\s+(?:in\s+|within\s+|under\s+)?(\d{1,3})\s*(?:min|mins|minutes?)\b/,
    /(\d{1,3})\s*(?:min|mins|minutes?)\s*(?:delivery|eta|or\s+less|mein|me|tak)\b/,
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (m) {
      const n = Number(m[1]);
      if (n >= 5 && n <= 180) return n;
    }
  }
  return null;
}

export function parseSpice(text: string): { min: number | null; max: number | null } {
  const t = text.toLowerCase();
  if (/\b(?:less\s+spicy|mild|not\s+(?:too\s+)?spicy|low\s+spice|kam\s+(?:spicy|tikha|teekha)|no\s+spice|non[\s-]*spicy|baby\s+spice)\b/.test(t)) {
    return { min: null, max: 2 };
  }
  if (/\b(?:extra\s+spicy|very\s+spicy|super\s+spicy|fiery|max\s+spice|bahut\s+(?:spicy|tikha|teekha)|full\s+spice)\b/.test(t)) {
    return { min: 4, max: null };
  }
  if (/\b(?:spicy|spice|tikha|teekha|mirchi|masaledar)\b/.test(t)) {
    return { min: 3, max: null };
  }
  return { min: null, max: null };
}

function removeMoneyAndTime(text: string): string {
  return text
    .toLowerCase()
    .replace(/(?:under|below|less\s+than|within|upto|up\s+to|max(?:imum)?|budget(?:\s+of|\s+is|\s*:)?|<=?)\s*(?:rs\.?|inr|₹)?\s*\d{2,5}/g, ' ')
    .replace(/(?:rs\.?|inr|₹)\s*\d{2,5}/g, ' ')
    .replace(/\d{2,5}\s*(?:rs\.?|rupees?|inr|ke\s+andar|se\s+kam|tak|mein|me)\b/g, ' ')
    .replace(/(?:arrives?|arriving|deliver(?:ed|y)?|eta|reach(?:es)?|within|in)\s+(?:in\s+|within\s+|under\s+)?\d{1,3}\s*(?:min|mins|minutes?)\b/g, ' ')
    .replace(/\d{1,3}\s*(?:min|mins|minutes?)\b/g, ' ');
}

export function parseQuantity(original: string): { quantity: number; forTwo: boolean } {
  const text = removeMoneyAndTime(stripRestaurantClause(original));
  const words: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12 };
  // "for two" means two portions. "for two people" still means two portions.
  const forWord = text.match(/\bfor\s+(two|three|four|five|six|\d{1,2})\b/);
  if (forWord) {
    const n = words[forWord[1]] ?? Number(forWord[1]);
    if (n >= 1 && n <= 20) return { quantity: n, forTwo: n === 2 };
  }
  const m = text.match(/(?:^|\s)(\d{1,2})\s*(?:x\s+)?(?=[a-z])/);
  if (m) {
    const n = Number(m[1]);
    const rest = text.slice((m.index ?? 0) + m[0].length);
    if (n >= 2 && n <= 20 && !/^(?:minutes?|mins?|km|percent)/.test(rest)) return { quantity: n, forTwo: n === 2 };
  }
  const word = text.match(/\b(two|three|four|five|six|seven|eight|nine|ten|twelve)\s+(?:x\s+)?[a-z]/);
  if (word) {
    const n = words[word[1]];
    if (n >= 2 && n <= 20) return { quantity: n, forTwo: n === 2 };
  }
  return { quantity: 1, forTwo: false };
}

export function detectCuisine(text: string): string | null {
  const t = text.toLowerCase();
  // Explicit cuisine names win over dish hints.
  const explicit: Array<[RegExp, string]> = [
    [/\bsouth[\s-]*indian\b/, 'South Indian'],
    [/\bnorth[\s-]*indian\b/, 'North Indian'],
    [/\bstreet[\s-]*food\b/, 'Street Food'],
    [/\bchinese\b|\bindo[\s-]*chinese\b/, 'Chinese'],
    [/\bseafood\b/, 'Seafood'],
    [/\bhealthy\b|\bsalads?\b/, 'Healthy'],
    [/\bdesserts?\b|\bsweets?\b|\bmithai\b/, 'Desserts'],
  ];
  for (const [re, cuisine] of explicit) if (re.test(t)) return cuisine;
  // Plain "biryani" maps to the Biryani cuisine, but "chicken biryani" / "paneer biryani"
  // must stay a dish search because many restaurants of other cuisines serve it.
  if (/\bbiryani\b/.test(t) && !/\b(?:chicken|paneer|mutton|veg|egg|hyderabadi|dum|fish|prawn)\b/.test(t)) return 'Biryani';
  // If the request is essentially a dish, do not restrict cuisine: dish names are spread across restaurants.
  const cs = CUISINE_PATTERNS.find((c) => c.re.test(t));
  if (cs && !/\b(?:chicken|paneer|prawn|fish|egg|veg|mutton|dal|dosa|idli)\b/.test(t)) return cs.cuisine;
  return null;
}

export function parseRequest(original: string, currentCartEmpty: boolean): ParsedOrderRequest {
  const text = original.trim();
  const lower = text.toLowerCase();
  const allergens = extractAllergens(text);
  const restaurantName = extractRestaurantName(text);
  const budget = parseBudget(text);
  const etaMinutes = parseEta(text);
  const spice = parseSpice(text);
  const { quantity, forTwo } = parseQuantity(text);
  const cuisine = detectCuisine(text);
  const light = /\b(?:light|lighter|healthy|low[\s-]*(?:cal|calorie)|simple|easy\s+on\s+(?:the\s+)?stomach)\b/i.test(lower);
  const vegetarianOverride = /\b(?:vegetarian|veg(?:etarian)?|vegan|no\s+meat|meatless|shudh)\b/i.test(lower) && !/\bnon[\s-]*veg/i.test(lower);
  const jainOverride = /\bjain\b/i.test(lower);
  const recommends = /\b(?:whatever\s+(?:they|you)\s+(?:recommend|suggest|like)|chef'?s?\s+(?:choice|recommendation|special)|surprise\s+me|your\s+(?:choice|pick|recommendation)|dealer'?s?\s+choice)\b/i.test(lower);
  const hinglish = /\b(?:chahiye|karo|kijiye|kijie|bhejo|haan|haa|nahi|kitna|wala|wali|ke\s+andar|se\s+kam|order\s+kar|jaldi|pasand|khana|kuch|acha|accha|theek|thik|bilkul|mil\s+gaya|paisa|kam\s+(?:spicy|tikha))\b/i.test(lower);
  const wantsUsual = /\b(?:usual|same\s+as\s+(?:last|before)|my\s+last\s+order|repeat\s+(?:my|the)\s+last|order\s+again)\b/i.test(lower);
  const usualFrom = wantsUsual ? restaurantName : null;
  const greeting = /^(?:hi+|hello+|hey+|namaste|namaskar|good\s+(?:morning|afternoon|evening))\b[\s,!.]*$/i.test(lower);

  const makeItTwo = /\b(?:make\s+it\s+(?:two|2|double)|make\s+(?:that|them)\s+(?:two|2)|double\s+(?:it|that|them|the\s+order)|set\s+(?:it|that|quantity)?\s*(?:to\s+)?(?:two|2)|do\s+it\s+twice|two\s+of\s+(?:that|them|it))\b/i.test(lower);

  const swap = text.match(/\b(?:swap|replace|change|switch)\s+(?:out\s+)?(?:the\s+)?([a-z0-9\s]+?)\s+(?:for|with|to)\s+(?:something\s+|a\s+|an\s+)?([a-z0-9\s]+?)(?:[.?!]|$)/i);
  const isSwap = Boolean(swap);
  const swapOld = swap?.[1]?.trim() ?? '';
  const swapNew = swap?.[2]?.trim() ?? '';

  const remove = text.match(/\b(?:remove|delete|drop|take\s+out|hatao|hata\s+do)\s+(?:the\s+)?([a-z0-9\s]+?)(?:\s+from\s+(?:my\s+)?cart)?(?:[.?!]|$)/i);
  const isRemove = Boolean(remove);
  const removeTarget = remove?.[1]?.trim() ?? '';

  const cleaned = text
    .replace(DIET_DECLARATION_RE, ' ')
    .replace(NEGATED_ALLERGEN_RE, ' ')
    .replace(ALLERGEN_SUFFIX_RE, ' ');
  const dishTokens = keywordTokens(stripRestaurantClause(cleaned)).filter((t) => !EXTRA_STOP.has(t));

  const hasFilter = Boolean(budget != null || etaMinutes != null || spice.min != null || spice.max != null || cuisine || dishTokens.length > 0 || restaurantName || light || quantity > 1 || recommends || wantsUsual || isSwap || isRemove || makeItTwo || jainOverride);
  const vague = !hasFilter && (/\b(?:something|anything|whatever|surprise|nice|good|food|meal|dinner|lunch|hungry)\b/i.test(lower) || lower.length < 25);

  return {
    budget, allergens, etaMinutes, spiceMin: spice.min, spiceMax: spice.max, quantity, forTwo, cuisine, dishTokens,
    restaurantName, light, vegetarianOverride, jainOverride, recommends, hinglish, wantsUsual, usualFrom,
    isSwap, swapOld, swapNew, isRemove, removeTarget, makeItTwo, vague, greeting,
  };
}

export function matchTokensInName(tokens: string[], name: string): number {
  if (tokens.length === 0) return 0;
  const nameTokens = new Set(tokenize(name));
  let hits = 0;
  for (const token of tokens) {
    const stem = stemToken(token);
    if (nameTokens.has(stem)) hits++;
  }
  return hits;
}
