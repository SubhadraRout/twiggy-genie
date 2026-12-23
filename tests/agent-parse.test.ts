import { describe, expect, it } from 'vitest';
import { extractAllergens, isAffirmative, isPureRejection, parseBudget, parseEta, parseQuantity, parseRequest, parseSpice } from '../src/worker/agent/parse';

describe('agent request parsing', () => {
  it('parses budget, ETA, spice and dish for a natural request', () => {
    const p = parseRequest('order something spicy under 300 that arrives in 30 minutes', true);
    expect(p.budget).toBe(300);
    expect(p.etaMinutes).toBe(30);
    expect(p.spiceMin).toBe(3);
    expect(p.dishTokens).toEqual([]);
    expect(p.vague).toBe(false);
  });

  it('keeps "arriving in" from becoming a dish token', () => {
    const p = parseRequest('spicy under 300 arriving in 30 minutes', true);
    expect(p.budget).toBe(300);
    expect(p.etaMinutes).toBe(30);
    expect(p.dishTokens).toEqual([]);
  });

  it('detects a dish name and quantity', () => {
    const p = parseRequest('paneer biryani for two', true);
    expect(p.dishTokens).toEqual(['paneer', 'biryani']);
    expect(p.quantity).toBe(2);
    expect(p.forTwo).toBe(true);
  });

  it('detects multi-turn edits', () => {
    const swap = parseRequest('swap the paneer for something less spicy', false);
    expect(swap.isSwap).toBe(true);
    expect(swap.swapOld).toBe('paneer');
    expect(swap.swapNew).toBe('less spicy');
    expect(parseRequest('make it two', false).makeItTwo).toBe(true);
    const remove = parseRequest('remove the paneer from my cart', false);
    expect(remove.isRemove).toBe(true);
    expect(remove.removeTarget).toBe('paneer');
  });

  it('recognises Hinglish and "my usual"', () => {
    const hi = parseRequest('mujhe kuch spicy chahiye under 300', true);
    expect(hi.hinglish).toBe(true);
    expect(hi.spiceMin).toBe(3);
    expect(hi.budget).toBe(300);
    const usual = parseRequest("my usual from Meghana's", false);
    expect(usual.wantsUsual).toBe(true);
    expect(usual.usualFrom).toBe("Meghana's");
  });

  it('parses units and ranges', () => {
    expect(parseBudget('budget is ₹1,200 for two')).toBe(1200);
    expect(parseBudget('under 30 minutes')).toBe(null);
    expect(parseEta('deliver within 25 mins')).toBe(25);
    expect(parseSpice('not too spicy')).toEqual({ min: null, max: 2 });
    expect(parseSpice('extra spicy')).toEqual({ min: 4, max: null });
    expect(parseQuantity('2 x paneer tikka').quantity).toBe(2);
  });
});

describe('chat-only allergen restrictions', () => {
  it('turns "no peanuts" into a peanut restriction and keeps the dish query clean', () => {
    const text = 'order something spicy, no peanuts, under 300 that arrives in 30 minutes';
    expect(extractAllergens(text)).toEqual(['peanut']);
    const p = parseRequest(text, true);
    expect(p.allergens).toEqual(['peanut']);
    expect(p.budget).toBe(300);
    expect(p.etaMinutes).toBe(30);
    expect(p.spiceMin).toBe(3);
    expect(p.dishTokens).toEqual([]);
  });

  it('handles Hinglish "peanut nahi" and still keeps paneer as the dish', () => {
    const p = parseRequest('mujhe paneer chahiye, peanut nahi', true);
    expect(p.allergens).toEqual(['peanut']);
    expect(p.dishTokens).toEqual(['paneer']);
    expect(p.hinglish).toBe(true);
  });

  it('detects a follow-up restriction like "actually no dairy"', () => {
    expect(extractAllergens('order a dessert')).toEqual([]);
    expect(extractAllergens('actually no dairy')).toEqual(['dairy']);
    const p = parseRequest('actually no dairy', false);
    expect(p.allergens).toEqual(['dairy']);
    expect(p.dishTokens).toEqual([]);
  });

  it('supports other English and Hinglish phrasings and aliases', () => {
    expect(extractAllergens('I am allergic to soy')).toEqual(['soy']);
    expect(extractAllergens('gluten free please')).toEqual(['gluten']);
    expect(extractAllergens('without dairy under 350')).toEqual(['dairy']);
    expect(extractAllergens('dairy nahi chahiye')).toEqual(['dairy']);
    expect(extractAllergens('mujhe peanut se allergy hai')).toEqual(['peanut']);
    expect(extractAllergens('peanut ke bina')).toEqual(['peanut']);
    expect(extractAllergens('bina dairy')).toEqual(['dairy']);
    expect(extractAllergens('no tree nuts or shellfish')).toEqual(['shellfish', 'tree_nut']);
  });

  it('does not treat plain "no" or a negative allergy statement as a restriction', () => {
    expect(extractAllergens('no, make it two instead')).toEqual([]);
    expect(extractAllergens('I am not allergic to peanuts')).toEqual([]);
    expect(extractAllergens('add paneer tikka please')).toEqual([]);
  });
});

describe('yes / no decisions', () => {
  it('accepts clear yes replies', () => {
    for (const t of ['yes', 'Yes, place it', 'haan', 'confirm', 'ok go ahead', 'sure']) expect(isAffirmative(t)).toBe(true);
  });

  it('rejects negative or conditional replies', () => {
    for (const t of ['no', 'not yet', "don't", 'yes but remove the paneer', 'wait', 'nahi']) expect(isAffirmative(t)).toBe(false);
  });

  it('detects pure rejection', () => {
    expect(isPureRejection('no')).toBe(true);
    expect(isPureRejection('cancel it')).toBe(true);
    expect(isPureRejection('no, make it two instead')).toBe(false);
  });
});
