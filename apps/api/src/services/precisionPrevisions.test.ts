import { consoBilanCuve, visitesCuve } from './bilanCuve.service';
import { cuvesVides, essaisPrevisionSite, faussesAlertes, rejouerRegle, resumerPrevisions } from './precisionPrevisions.service';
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
      expect(e.source).toBe('bilan');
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

  it('erreur en jours : rapportée à la conso habituelle du site, un creux n\'écarte pas l\'intervalle', () => {
    const s = siteRegulier();
    // Semaine presque sans marche (7 L au lieu de 350), puis reprise normale.
    for (let k = 6; k < s.visites.length; k++) s.visites[k] = { ...s.visites[k], litres: s.visites[k].litres + 343 };
    const essais = essaisPrevisionSite(s, depuis, jusqua);
    const creux = essais[5];
    expect(creux.consoReelleJour).toBeCloseTo(1);
    expect(creux.consoSiteJour).toBeCloseTo(45.1, 1);
    expect(creux.prevu.PLATEFORME.ecartJours).toBeCloseTo(creux.prevu.PLATEFORME.ecartL! / creux.consoSiteJour!);
    expect(resumerPrevisions(essais, 'PLATEFORME')!.nJours).toBe(essais.length);
  });

  it('fausses alertes : cuves annoncées vides et trouvées pleines', () => {
    const s = siteRegulier();
    s.theorique.consoTheoriqueJour = 1000;
    const essais = essaisPrevisionSite(s, depuis, jusqua);
    expect(faussesAlertes(essais, 'THEORIQUE')).toEqual({ n: 10, sur: 10 });
    expect(faussesAlertes(essais.slice(1), 'PLATEFORME')).toEqual({ n: 0, sur: 9 });
  });
});

describe('règle de proposition rejouée', () => {
  const essai = (depart: number, conso: number, mesure: number, p: { entrees?: number; categorie?: string } = {}) => ({
    depart, entrees: p.entrees ?? 0, jours: 30, mesure, categorie: p.categorie ?? (mesure <= 50 ? 'VIDE_A_LA_MESURE' : 'MESURABLE'),
    prevu: { PLATEFORME: { consoJour: conso } },
  }) as unknown as Parameters<typeof rejouerRegle>[0][number];

  it('compte vide une cuve descendue au robinet, et ne juge que les intervalles exploitables', () => {
    const vus: number[] = [];
    const r = rejouerRegle([
      essai(250, 1, 40),                    // 220 L estimés : signalé, trouvé vide
      essai(250, 1, 65),                    // il reste 65 L, mais sous le robinet : vide aussi
      essai(250, 1, 200),                   // signalé, la cuve a tenu
      essai(900, 1, 0),                     // 870 L estimés : non signalé, vide quand même
      essai(100, 9, 80),                    // estimation jamais négative
      essai(65, 1, 0),                      // déjà sous le robinet au départ : hors sujet
      essai(250, 1, 40, { entrees: 1000 }), // livré entre-temps : hors sujet
      essai(250, 1, 40, { categorie: 'LIVRAISON_AMBIGUE' }),
    ], () => 69, (stock) => { vus.push(stock); return stock <= 300; });
    expect(vus).toEqual([220, 220, 220, 870, 0]);
    expect(r).toEqual({ sur: 5, vides: 3, signalements: 4, signalementsVides: 2 });
  });
});

describe('bilan de cuve', () => {
  const v = (k: number, litres: number) => ({ date: jour(k), litres });

  it('total sorti ÷ total des jours sur les trois derniers intervalles', () => {
    // 100 L/j au début (hors des trois derniers), puis 50 L/j.
    expect(consoBilanCuve([v(0, 5000), v(10, 4000), v(20, 3500), v(30, 3000), v(40, 2500)], [], jour(40))).toBeCloseTo(50);
  });

  it('ne connaît rien d\'après la date demandée', () => {
    expect(consoBilanCuve([v(0, 5000), v(10, 4500), v(20, 0)], [v(12, 3000)], jour(10))).toBeCloseTo(50);
  });

  it('livraison saisie le jour d\'une visite : la visite est sautée, le total reste juste', () => {
    // Livraison de 2 000 L notée juste après la jauge, alors qu'elle y est déjà.
    const visites = [v(0, 3000), v(10, 4500), v(20, 4000)];
    expect(consoBilanCuve(visites, [v(10.1, 2000)], jour(20))).toBeCloseTo(50);
  });

  it('cuve finie vide ou remontée inexpliquée : intervalle écarté', () => {
    expect(consoBilanCuve([v(0, 1000), v(10, 500), v(20, 0)], [], jour(20))).toBeCloseTo(50);
    expect(consoBilanCuve([v(0, 1000), v(10, 3000)], [], jour(10))).toBeNull();
  });

  it('un niveau par jour, le dernier, sans les jauges au-delà de la cuve', () => {
    const j = [v(0, 900), v(0.1, 800), v(10, 5000), { date: jour(20), litres: null }, v(30, 600)];
    expect(visitesCuve(j, 1000).map((x) => x.litres)).toEqual([800, 600]);
    expect(visitesCuve(j, null).map((x) => x.litres)).toEqual([800, 5000, 600]);
  });

  it('groupe à l\'arrêt : zéro est une réponse', () => {
    expect(consoBilanCuve([v(0, 1000), v(10, 1000)], [], jour(10))).toBe(0);
  });
});
