import { litresSousHauteur } from './fondCuve.service';

describe('fond de cuve', () => {
  const bareme = (...p: [number, number][]) => ({ baremage: p.map(([hauteurCm, litres]) => ({ hauteurCm, litres })) });

  it('même hauteur, litres propres à chaque cuve ; à défaut, la part médiane de la capacité', () => {
    const r = litresSousHauteur([
      { id: 'cylindre', capacite: 5000, config: bareme([6.8, 66], [7, 69], [174.6, 5173]) },           // 1,38 %
      { id: 'rectangle', capacite: 2000, config: { formeCuve: 'RECTANGULAIRE', cuveLongueurCm: 200, cuveLargeurCm: 100, cuveHauteurCm: 100 } }, // 140 L, 7 %
      { id: 'bigbang', capacite: 2000, config: bareme([10, 77], [123, 2192]) },                         // sous le 1er point : 53,9 L, 2,7 %
      { id: 'sansBareme', capacite: 1000, config: {} },
      { id: 'inconnue', capacite: null, config: {} },
    ], 7);
    expect(r.get('cylindre')).toEqual({ litres: 69, estime: false });
    expect(r.get('rectangle')).toEqual({ litres: 140, estime: false });
    expect(r.get('bigbang')).toEqual({ litres: 53.9, estime: false });
    expect(r.get('sansBareme')).toEqual({ litres: 27, estime: true });
    expect(r.has('inconnue')).toBe(false);
  });

  it('aucune cuve calculable : rien n\'est inventé', () => {
    expect(litresSousHauteur([{ id: 'a', capacite: 2000, config: {} }], 7).size).toBe(0);
  });
});
