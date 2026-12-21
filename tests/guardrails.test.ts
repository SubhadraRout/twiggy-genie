import { describe, expect, it } from 'vitest';
import { checkDishSafety, keywordTokens, narrowerDiet } from '../src/worker/catalog';

const dish = (over: Partial<{ veg_type: 'veg' | 'egg' | 'nonveg'; jain_friendly: boolean; allergens: string[] }> = {}) => ({
  veg_type: over.veg_type ?? 'veg',
  jain_friendly: over.jain_friendly ?? false,
  allergens: (over.allergens ?? []) as never[],
});

describe('hard diet and allergen guardrails', () => {
  it('allows a safe Jain dish for a Jain user', () => {
    const res = checkDishSafety({ diet: 'jain', allergens: [] }, dish({ jain_friendly: true }));
    expect(res.compatible).toBe(true);
  });

  it('blocks non-Jain-friendly veg dishes for a Jain user', () => {
    const res = checkDishSafety({ diet: 'jain', allergens: [] }, dish({ jain_friendly: false }));
    expect(res.compatible).toBe(false);
    expect(res.code).toBe('DIET_CONFLICT');
  });

  it('blocks non-veg for veg, egg and Jain users but allows it for nonveg', () => {
    const nonVeg = dish({ veg_type: 'nonveg' });
    expect(checkDishSafety({ diet: 'veg', allergens: [] }, nonVeg).compatible).toBe(false);
    expect(checkDishSafety({ diet: 'jain', allergens: [] }, nonVeg).compatible).toBe(false);
    expect(checkDishSafety({ diet: 'egg', allergens: [] }, nonVeg).compatible).toBe(false);
    expect(checkDishSafety({ diet: 'nonveg', allergens: [] }, nonVeg).compatible).toBe(true);
  });

  it('allows egg dishes for eggetarian users and blocks them for veg users', () => {
    const eggDish = dish({ veg_type: 'egg' });
    expect(checkDishSafety({ diet: 'egg', allergens: [] }, eggDish).compatible).toBe(true);
    expect(checkDishSafety({ diet: 'veg', allergens: [] }, eggDish).compatible).toBe(false);
  });

  it('blocks the user allergen even when the diet is fine', () => {
    const res = checkDishSafety({ diet: 'nonveg', allergens: ['peanut', 'dairy'] }, dish({ allergens: ['dairy'] }));
    expect(res.compatible).toBe(false);
    expect(res.code).toBe('ALLERGEN_CONFLICT');
    expect(res.reasons.join(' ')).toContain('dairy');
  });

  it('reports both allergen and diet reasons when both fail', () => {
    const res = checkDishSafety({ diet: 'veg', allergens: ['shellfish'] }, dish({ veg_type: 'nonveg', allergens: ['shellfish'] }));
    expect(res.compatible).toBe(false);
    expect(res.reasons).toHaveLength(2);
  });

  it('lets search flags narrow the diet but never widen it', () => {
    expect(narrowerDiet('jain', true, false)).toBe('jain');
    expect(narrowerDiet('veg', true, false)).toBe('veg');
    expect(narrowerDiet('veg', false, true)).toBe('jain');
    expect(narrowerDiet('nonveg', true, false)).toBe('veg');
    expect(narrowerDiet('veg', false, false)).toBe('veg');
  });
});

describe('keyword tokenization', () => {
  it('drops filler words and stems plurals', () => {
    expect(keywordTokens('order something under 300 that arrives in 30 minutes')).toEqual([]);
    expect(keywordTokens('paneer biryanis')).toEqual(['paneer', 'biryani']);
  });
});
