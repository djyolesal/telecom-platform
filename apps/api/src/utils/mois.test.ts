import { moisCourt } from './mois';

describe('moisCourt', () => {
  it('écrit les mois en français', () => {
    expect(moisCourt(new Date(2026, 7, 15))).toBe('août 26');
    expect(moisCourt(new Date(2026, 1, 1))).toBe('févr. 26');
  });

  it('distingue les douze mois (ce libellé sert aussi de clé de regroupement)', () => {
    const mois = Array.from({ length: 12 }, (_, i) => moisCourt(new Date(2026, i, 1)));
    expect(new Set(mois).size).toBe(12);
  });
});
