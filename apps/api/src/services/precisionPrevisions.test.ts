import { cuvesVides, essaisPrevisionSite, resumerPrevisions } from './precisionPrevisions.service';
import { ReleveConsoLite } from './replenishment.service';

const DAY = 86_400_000;
const t0 = Date.UTC(2026, 7, 1, 9);
const jour = (k: number) => new Date(t0 + k * DAY);

/** Site régulier : 5 h de marche par jour à 10 L/h = 50 L/j, visite chaque semaine. */
function siteRegulier(livraison?: { jour: number; litres: number; enregistree: boolean }) {
  const releves: ReleveConsoLite[] = [];
  const visites: { date: Date; litres: number }[] = [];
  let niveau = 5000;
  for (let k = 0; k <= 70; k += 7) {
    if (k > 0) {
      niveau -= 350;
      if (livraison && livraison.jour > k - 7 && livraison.jour <= k) niveau += livraison.litres;
    }
    releves.push({ date: jour(k), groupeId: 'g', conso: k ? 350 : null, heures: k ? 35 : null, index: 1000 + k * 5 });
    visites.push({ date: jour(k), litres: niveau });
  }
  const evenements = livraison?.enregistree ? [{ date: jour(livraison.jour), litres: livraison.litres }] : [];
  return {
    visites, releves, evenements,
    theorique: { consoTheoriqueJour: 80, litresParHeure: 16, heuresJourTheorique: 5 },
    heuresRegionAu: () => null,
  };
}

describe('justesse des prévisions rejouées', () => {
  const depuis = jour(0);
  const jusqua = jour(100);

  it('site régulier : la plateforme tombe juste, la formule théorique se trompe et le dit', () => {
    const essais = essaisPrevisionSite(siteRegulier(), depuis, jusqua);
    expect(essais).toHaveLength(10);
    const suivis = essais.slice(2); // dès qu'il y a de l'historique
    for (const e of suivis) {
      expect(e.categorie).toBe('MESURABLE');
      expect(e.source).toBe('horametre');
      expect(Math.abs(e.prevu.PLATEFORME.ecartL!)).toBeLessThan(5);
      expect(e.consoReelleJour).toBeCloseTo(50);
    }
    // Théorique 80 L/j au lieu de 50 : pessimiste de 30 × 7 = 210 L, soit 4,2 jours.
    expect(suivis[0].prevu.THEORIQUE.ecartL).toBeCloseTo(-210);
    expect(suivis[0].prevu.THEORIQUE.ecartJours).toBeCloseTo(-4.2);
    const r = resumerPrevisions(suivis, 'THEORIQUE')!;
    expect(r.pessimiste2Jours).toBe(100);
    expect(r.optimiste2Jours).toBe(0);
  });

  it('livraison enregistrée : rejouée dans la prévision, pas d\'écart', () => {
    const essais = essaisPrevisionSite(siteRegulier({ jour: 30, litres: 2000, enregistree: true }), depuis, jusqua);
    const avec = essais.find((e) => e.entrees === 2000)!;
    expect(avec.categorie).toBe('MESURABLE');
    expect(Math.abs(avec.prevu.PLATEFORME.ecartL!)).toBeLessThan(5);
  });

  it('livraison absente des données : écartée comme donnée manquante, pas comptée comme erreur', () => {
    const essais = essaisPrevisionSite(siteRegulier({ jour: 30, litres: 2000, enregistree: false }), depuis, jusqua);
    expect(essais.filter((e) => e.categorie === 'REMONTEE_SANS_LIVRAISON')).toHaveLength(1);
  });

  it('cuve vide à la mesure : vraie conso inconnue, catégorie à part', () => {
    const s = siteRegulier();
    s.visites[5] = { ...s.visites[5], litres: 0 };
    const essais = essaisPrevisionSite(s, depuis, jusqua);
    expect(essais.find((e) => e.au.getTime() === s.visites[5].date.getTime())!.categorie).toBe('VIDE_A_LA_MESURE');
    // La prévision croyait la cuve encore pleine : rupture manquée, comptée à part.
    expect(cuvesVides(essais)).toMatchObject({ total: 1, vues: 0 });
  });

  it('livraison saisie à moins de 24 h d\'une visite : on ne sait pas de quel côté, écartée', () => {
    const essais = essaisPrevisionSite(siteRegulier({ jour: 27.8, litres: 2000, enregistree: true }), depuis, jusqua);
    expect(essais.filter((e) => e.categorie === 'LIVRAISON_AMBIGUE')).toHaveLength(2);
  });

  it('stock prévu négatif conservé : l\'erreur n\'est pas bridée à zéro', () => {
    const s = siteRegulier();
    s.theorique.consoTheoriqueJour = 1000;
    const e = essaisPrevisionSite(s, depuis, jusqua)[2];
    expect(e.prevu.THEORIQUE.stockPrevu).toBeLessThan(0);
    expect(e.prevu.THEORIQUE.ecartL).toBeCloseTo(-6650);
  });

  it('période bornée : seules les visites mesurées dans la période sont rejouées', () => {
    expect(essaisPrevisionSite(siteRegulier(), jour(20), jour(40))).toHaveLength(3);
  });
});
