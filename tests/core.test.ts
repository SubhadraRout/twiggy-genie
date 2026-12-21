import { describe, expect, it } from 'vitest';
import {
  haversineKm,
  normalizeAllergens,
  normalizeCity,
  normalizeDiet,
  priceCart,
  travelMinutes,
} from '../src/shared/core';

describe('pricing', () => {
  it('returns zeros for an empty cart', () => {
    expect(priceCart([])).toEqual({ subtotal: 0, delivery_fee: 0, tax: 0, total: 0 });
  });

  it('adds ₹25 delivery and 5% GST below ₹299', () => {
    expect(priceCart([{ price: 92, quantity: 1 }])).toEqual({ subtotal: 92, delivery_fee: 25, tax: 5, total: 122 });
  });

  it('gives free delivery at exactly ₹299', () => {
    expect(priceCart([{ price: 299, quantity: 1 }])).toEqual({ subtotal: 299, delivery_fee: 0, tax: 15, total: 314 });
  });

  it('rounds GST to the nearest rupee', () => {
    expect(priceCart([{ price: 409, quantity: 2 }])).toEqual({ subtotal: 818, delivery_fee: 0, tax: 41, total: 859 });
  });
});

describe('profile normalization', () => {
  it('maps diet aliases', () => {
    expect(normalizeDiet('vegetarian')).toBe('veg');
    expect(normalizeDiet('Jain')).toBe('jain');
    expect(normalizeDiet('eggetarian')).toBe('egg');
    expect(normalizeDiet('non-veg')).toBe('nonveg');
    expect(() => normalizeDiet('keto')).toThrow();
  });

  it('maps allergen aliases, dedupes and sorts', () => {
    expect(normalizeAllergens(['Peanuts', 'tree nuts', 'milk', 'peanut'])).toEqual(['dairy', 'peanut', 'tree_nut']);
    expect(normalizeAllergens(['groundnut', 'tree_nuts'])).toEqual(['peanut', 'tree_nut']);
    expect(() => normalizeAllergens(['shellfish', 'kiwi'])).toThrow(/Unknown allergen/);
  });

  it('normalizes city names and rejects unknown cities', () => {
    expect(normalizeCity('bengaluru')).toBe('Bengaluru');
    expect(normalizeCity('')).toBe('Bengaluru');
    expect(() => normalizeCity('Atlantis')).toThrow();
  });
});

describe('ETA helpers', () => {
  it('rounds travel time up at 24 km/h', () => {
    expect(travelMinutes(0)).toBe(0);
    expect(travelMinutes(0.2)).toBe(1);
    expect(travelMinutes(4)).toBe(10);
    expect(travelMinutes(8.1)).toBe(21);
  });

  it('computes haversine distance in km', () => {
    const d = haversineKm({ lat: 12.9716, lng: 77.5946 }, { lat: 12.9716, lng: 77.5946 });
    expect(d).toBe(0);
    const delhiToMumbai = haversineKm({ lat: 28.6139, lng: 77.209 }, { lat: 19.076, lng: 72.8777 });
    expect(delhiToMumbai).toBeGreaterThan(1100);
    expect(delhiToMumbai).toBeLessThan(1300);
  });
});
