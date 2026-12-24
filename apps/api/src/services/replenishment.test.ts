import { candidatsComplement, livraisonsPrevuesParSite, LignePrevueLite, prioriteAppro, sitesHorsTournees, suggestTournees, SiteForecast } from './replenishment.service';

let seq = 0;
function site(p: Partial<SiteForecast>): SiteForecast {
  seq += 1;
  return {
    siteId: p.siteId ?? `s${seq}`, code: p.code ?? `S${seq}`, nom: p.nom ?? `Site ${seq}`,
    region: p.region ?? 'Maritime',
    latitude: p.latitude ?? null, longitude: p.longitude ?? null,
    capaciteCuve: p.capaciteCuve === undefined ? 10000 : p.capaciteCuve, stockActuel: p.stockActuel ?? 0, fondCuve: 0, niveauCuve: p.niveauCuve ?? null, stockMesure: 0,
    consoJour: 100, consoTheoriqueJour: 100, tendance: 'STABLE', source: 'historique',
    derniereMesure: null, heuresGEJour: null,
    autonomieJours: p.autonomieJours === undefined ? 5 : p.autonomieJours, dateRupture: null,
    dateLivraisonCible: p.dateLivraisonCible ?? null, joursAvantLivraison: p.joursAvantLivraison ?? 5,
    quantiteRecommandee: p.quantiteRecommandee ?? 1000, priorite: 'URGENT',
    rangEnergie: p.rangEnergie ?? 0,
    livraisonPrevue: p.livraisonPrevue ?? null,
  };
}

describe('suggestTournees', () => {
  it('aucune tournée si aucune quantité à livrer', () => {
    const t = suggestTournees([site({ quantiteRecommandee: 0 })], 10000);
    expect(t).toHaveLength(0);
  });

  it('respecte la capacité du camion (bin-packing)', () => {
    const sites = [
      site({ quantiteRecommandee: 4000, latitude: 6.1, longitude: 1.2 }),
      site({ quantiteRecommandee: 4000, latitude: 6.2, longitude: 1.3 }),
      site({ quantiteRecommandee: 4000, latitude: 6.3, longitude: 1.4 }),
    ];
    const t = suggestTournees(sites, 10000);
    expect(t.length).toBe(2); // 4000+4000 puis 4000
    for (const tour of t) expect(tour.total).toBeLessThanOrEqual(10000);
    const totalSites = t.reduce((s, x) => s + x.sites.length, 0);
    expect(totalSites).toBe(3); // tous les sites placés
  });

  it('ne mélange pas les régions dans une tournée', () => {
    const sites = [
      site({ region: 'Maritime', quantiteRecommandee: 2000 }),
      site({ region: 'Plateaux', quantiteRecommandee: 2000 }),
    ];
    const t = suggestTournees(sites, 10000);
    for (const tour of t) {
      const regions = new Set(tour.sites.map((s) => s.siteId));
      expect(regions.size).toBeGreaterThan(0);
    }
    expect(t.length).toBe(2); // une tournée par région
  });

  it('découpe un besoin supérieur à la capacité en plusieurs passages (rien perdu)', () => {
    const t = suggestTournees([site({ quantiteRecommandee: 15000 })], 10000);
    // 15 000 L / camion 10 000 → 2 tournées (10 000 + 5 000), surplus conservé.
    expect(t).toHaveLength(2);
    const volumeTotal = t.reduce((s, x) => s + x.total, 0);
    expect(volumeTotal).toBe(15000);
    // Chaque part est marquée passage i / 2.
    const parts = t.flatMap((x) => x.sites.map((s) => s.quantite)).sort((a, b) => b - a);
    expect(parts).toEqual([10000, 5000]);
    expect(t.every((x) => x.sites.every((s) => s.nbPassages === 2))).toBe(true);
  });

  it('calcule le taux de remplissage et la distance', () => {
    const t = suggestTournees([
      site({ quantiteRecommandee: 5000, latitude: 6.1, longitude: 1.2 }),
      site({ quantiteRecommandee: 5000, latitude: 6.5, longitude: 1.6 }),
    ], 10000);
    expect(t).toHaveLength(1);
    expect(t[0].tauxRemplissage).toBe(100);
    expect(t[0].distanceKm).toBeGreaterThan(0); // deux points distincts
  });

  it('inclut les sites sans coordonnées GPS', () => {
    const t = suggestTournees([
      site({ quantiteRecommandee: 3000, latitude: null, longitude: null }),
      site({ quantiteRecommandee: 3000, latitude: 6.2, longitude: 1.3 }),
    ], 10000);
    const totalSites = t.reduce((s, x) => s + x.sites.length, 0);
    expect(totalSites).toBe(2);
  });
});

// ── Estimation découplée de la consommation (GE secours réaliste) ──
import { autonomieDe, consoRetenue, estALivrer, estimerConsoJour, heuresJourDeclarees, heuresJourDepuisIndex, niveauCuveDe, tauxHoraireReel, ReleveConsoLite } from './replenishment.service';
import { mediane } from '../utils/mediane';

const J = 86_400_000;
const T0 = new Date('2026-06-01T08:00:00Z').getTime();
const rel = (jour: number, p: Partial<ReleveConsoLite>): ReleveConsoLite => ({
  date: new Date(T0 + jour * J), groupeId: p.groupeId ?? 'g1',
  conso: p.conso ?? null, heures: p.heures ?? null, index: p.index ?? null,
});

describe('heuresJourDepuisIndex', () => {
  it('déduit les h/j du compteur horaire (Δindex/Δjours)', () => {
    // 40 h de marche en 10 jours → 4 h/j constants.
    const h = heuresJourDepuisIndex([rel(0, { index: 1000 }), rel(5, { index: 1020 }), rel(10, { index: 1040 })]);
    expect(h).toBeCloseTo(4, 1);
  });

  it('somme les groupes d\'un site multi-GE et rejette les index aberrants', () => {
    const h = heuresJourDepuisIndex([
      rel(0, { groupeId: 'g1', index: 100 }), rel(10, { groupeId: 'g1', index: 130 }), // 3 h/j
      rel(0, { groupeId: 'g2', index: 500 }), rel(10, { groupeId: 'g2', index: 520 }), // 2 h/j
      rel(11, { groupeId: 'g2', index: 100 }), // compteur remplacé (recul) → ignoré
    ]);
    expect(h).toBeCloseTo(5, 1);
  });

  describe('groupe remplacé ou parti', () => {
    const ancien = [0, 10, 20].map((j) => rel(j, { groupeId: 'ancien', index: 9000 + j * 5 })); // 5 h/j
    const neuf = (js: number[]) => js.map((j) => rel(j, { groupeId: 'neuf', index: j * 4 }));    // 4 h/j

    it('successeur mesuré : les heures de l\'ancien ne s\'ajoutent plus', () => {
      const rs = [...ancien, ...neuf([30, 40])];
      expect(heuresJourDepuisIndex(rs, new Set(['neuf']))).toBeCloseTo(4, 1);
      expect(heuresJourDepuisIndex(rs)).toBeCloseTo(9, 1); // sans la liste des actifs : ancien comportement
    });

    it('successeur relevé une seule fois, ou jamais : l\'ancien reste la meilleure estimation', () => {
      expect(heuresJourDepuisIndex([...ancien, ...neuf([30])], new Set(['neuf']))).toBeCloseTo(5, 1);
      expect(heuresJourDepuisIndex(ancien, new Set(['neuf']))).toBeCloseTo(5, 1);
    });

    it('un des deux groupes remplacé : rien n\'est retiré avant que le nouveau soit mesuré', () => {
      const reste = (js: number[]) => js.map((j) => rel(j, { groupeId: 'reste', index: j * 3 })); // 3 h/j
      const actifs = new Set(['reste', 'neuf']);
      expect(heuresJourDepuisIndex([...ancien, ...reste([0, 10, 20, 30]), ...neuf([30])], actifs)).toBeCloseTo(8, 1);
      expect(heuresJourDepuisIndex([...ancien, ...reste([0, 10, 20, 30, 40]), ...neuf([30, 40])], actifs)).toBeCloseTo(7, 1);
    });

    it('groupe retiré après la dernière visite : compté jusqu\'au prochain relevé sans lui', () => {
      const reste = [0, 10, 20].map((j) => rel(j, { groupeId: 'reste', index: j * 3 }));
      expect(heuresJourDepuisIndex([...ancien, ...reste], new Set(['reste']))).toBeCloseTo(8, 1);
      expect(heuresJourDepuisIndex([...ancien, ...reste, rel(30, { groupeId: 'reste', index: 90 })], new Set(['reste']))).toBeCloseTo(3, 1);
    });

    it('groupe actif non relevé à la dernière visite : toujours compté', () => {
      const g2 = [0, 10, 20, 30].map((j) => rel(j, { groupeId: 'g2', index: j * 3 }));
      expect(heuresJourDepuisIndex([...ancien, ...g2], new Set(['ancien', 'g2']))).toBeCloseTo(8, 1);
    });

    it('même règle sur les heures déclarées', () => {
      const h = (g: string, js: number[], heures: number) => js.map((j) => rel(j, { groupeId: g, heures }));
      const rs = [...h('ancien', [0, 10, 20], 50), ...h('neuf', [30, 40], 40)];
      expect(heuresJourDeclarees(rs, new Set(['neuf']))).toBeCloseTo(4, 1);
      expect(heuresJourDeclarees(rs)).toBeCloseTo(9, 1);
    });

    it('conso du site : plus de doublon après remplacement', () => {
      const releves = [
        ...[0, 10, 20].map((j) => rel(j, { groupeId: 'ancien', index: 9000 + j * 5, heures: j ? 50 : null, conso: j ? 200 : null })),
        rel(30, { groupeId: 'neuf', index: 100 }),
        ...[40, 50].map((j) => rel(j, { groupeId: 'neuf', index: 100 + (j - 30) * 5, heures: 50, conso: 200 })),
      ];
      const e = estimerConsoJour({ litresParHeureTheorique: 10, heuresJourTheorique: 8, releves, groupesActifs: new Set(['neuf']) });
      expect(e.consoJour).toBeCloseTo(20, 1); // 5 h/j × 4 L/h, et non 40
    });
  });

  it('null sans aucun index', () => {
    expect(heuresJourDepuisIndex([rel(0, { conso: 50 }), rel(5, { conso: 40 })])).toBeNull();
  });
});

describe('tauxHoraireReel', () => {
  it('Σ litres ÷ Σ heures sur les relevés complets', () => {
    // 120 L pour 30 h → 4 L/h.
    const t = tauxHoraireReel([rel(0, { conso: 80, heures: 20 }), rel(5, { conso: 40, heures: 10 })]);
    expect(t).toBeCloseTo(4, 2);
  });

  it('null si moins de 10 h cumulées (trop bruité)', () => {
    expect(tauxHoraireReel([rel(0, { conso: 20, heures: 5 })])).toBeNull();
  });

  it('deux groupes : litres du site ÷ heures des DEUX groupes', () => {
    // 200 L pour 25 h + 25 h ; la jauge n'est portée que par g1.
    const t = tauxHoraireReel([
      rel(5, { groupeId: 'g1', conso: 200, heures: 25 }), rel(5, { groupeId: 'g2', heures: 25 }),
    ]);
    expect(t).toBeCloseTo(4, 2);
  });

  it('visite où il manque les heures d\'un groupe en service : écartée', () => {
    const t = tauxHoraireReel([
      rel(0, { groupeId: 'g1', conso: 200, heures: 25 }), rel(0, { groupeId: 'g2', heures: 25 }),
      rel(7, { groupeId: 'g1', conso: 200, heures: 25 }), // g2 non relevé : 200 L pour 25 h serait faux
      rel(14, { groupeId: 'g1', conso: 200, heures: 25 }), rel(14, { groupeId: 'g2', heures: 25 }),
    ]);
    expect(t).toBeCloseTo(4, 2);
  });

  it('groupe remplacé : l\'ancien ne disqualifie pas les visites du nouveau', () => {
    const t = tauxHoraireReel([
      rel(0, { groupeId: 'ancien', conso: 60, heures: 20 }),
      rel(7, { groupeId: 'neuf', conso: 100, heures: 20 }),
    ]);
    expect(t).toBeCloseTo(4, 2);
  });
});

describe('estimerConsoJour', () => {
  const base = { litresParHeureTheorique: 10, heuresJourTheorique: 8 };

  it('priorité 1 : débit réel × heures compteur (source horametre)', () => {
    // Compteur : 4 h/j ; débit réel : 120 L / 30 h = 4 L/h → 16 L/j (et non 80 L/j théoriques).
    const e = estimerConsoJour({
      ...base,
      releves: [
        rel(0, { index: 1000, conso: 80, heures: 20 }),
        rel(5, { index: 1020, conso: 40, heures: 10 }),
        rel(10, { index: 1040 }),
      ],
    });
    expect(e.source).toBe('horametre');
    expect(e.consoJour).toBeCloseTo(16, 0);
    expect(e.heuresJour).toBeCloseTo(4, 1);
    expect(e.tauxHoraireLh).toBeCloseTo(4, 1);
  });

  it('priorité 2 : EWMA des litres quand les heures manquent', () => {
    const e = estimerConsoJour({ ...base, releves: [rel(0, { conso: 50 }), rel(5, { conso: 100 }), rel(10, { conso: 100 })] });
    expect(e.source).toBe('historique');
    expect(e.consoJour).toBeGreaterThan(0);
  });

  it('deux relevés à dix minutes d\'écart : pas de consommation démesurée', () => {
    // 50 L/j réels ; la reprise de saisie du jour 10 annonçait 30 L en 10 min, soit 4 320 L/j.
    const e = estimerConsoJour({ ...base, releves: [
      rel(0, { conso: 250 }), rel(5, { conso: 250 }), rel(10, { conso: 220 }), rel(10 + 10 / 1440, { conso: 30 }), rel(15, { conso: 220 }),
    ] });
    expect(e.source).toBe('historique');
    expect(e.consoJour).toBeGreaterThan(44);
    expect(e.consoJour).toBeLessThan(51);
  });

  it('relevés tous pris le même jour : aucune conso journalière à en tirer', () => {
    const e = estimerConsoJour({ ...base, releves: [rel(0, { conso: 50 }), rel(0.01, { conso: 40 })] });
    expect(e.source).toBe('theorique');
  });

  it('deux groupes à 12 h/j chacun : conso du site, pas le double', () => {
    // 72 L/j réels : 24 h de groupe par jour à 3 L/h.
    const releves = [0, 10, 20, 30].flatMap((j) => [
      rel(j, { groupeId: 'g1', index: 1000 + j * 12, heures: j ? 120 : null, conso: j ? 720 : null }),
      rel(j, { groupeId: 'g2', index: 5000 + j * 12, heures: j ? 120 : null }),
    ]);
    const e = estimerConsoJour({ ...base, releves });
    expect(e.source).toBe('horametre');
    expect(e.heuresJour).toBeCloseTo(24, 1);
    expect(e.consoJour).toBeCloseTo(72, 0);
  });

  it('deux groupes sans litres : débit théorique MOYEN d\'un groupe × heures cumulées', () => {
    const releves = [0, 10].flatMap((j) => [
      rel(j, { groupeId: 'g1', index: 1000 + j * 12 }), rel(j, { groupeId: 'g2', index: 5000 + j * 12 }),
    ]);
    const e = estimerConsoJour({ litresParHeureTheorique: 6, heuresJourTheorique: 24, nbGroupes: 2, releves });
    expect(e.consoJour).toBeCloseTo(72, 0);
  });

  it('priorité 4 : médiane régionale × débit théorique quand le site n\'a rien', () => {
    const e = estimerConsoJour({ ...base, releves: [], heuresJourRegion: 2.5 });
    expect(e.source).toBe('regional');
    expect(e.consoJour).toBeCloseTo(25, 1); // 10 L/h × 2,5 h/j
  });

  it('priorité 5 : théorique kVA en dernier recours (8 h/j × 10 L/h)', () => {
    const e = estimerConsoJour({ ...base, releves: [] });
    expect(e.source).toBe('theorique');
    expect(e.consoJour).toBeCloseTo(80, 1);
  });
});

describe('bilan de cuve, source première', () => {
  const releves = [rel(0, { index: 1000, conso: 80, heures: 20 }), rel(5, { index: 1020, conso: 40, heures: 10 }), rel(10, { index: 1040 })];
  const base = { litresParHeureTheorique: 10, heuresJourTheorique: 8, releves };

  it('passe avant débit × heures, dont les heures restent affichées', () => {
    const e = estimerConsoJour({ ...base, bilanCuveJour: 12 });
    expect(e).toMatchObject({ source: 'bilan', consoJour: 12 });
    expect(e.heuresJour).toBeCloseTo(4, 1);
  });

  it('jauges insuffisantes : repli sur l\'ancien calcul', () => {
    expect(estimerConsoJour({ ...base, bilanCuveJour: null }).source).toBe('horametre');
  });

  it('zéro du bilan : une mesure ; zéro d\'une autre source : donnée absente, formule théorique', () => {
    const arret = [0, 10, 20].map((j) => rel(j, { index: 1000 + j * 0.1 }));
    const e = estimerConsoJour({ ...base, releves: arret, bilanCuveJour: 0 });
    expect(e.source).toBe('bilan');
    expect(consoRetenue(e, 80)).toBe(0);
    expect(consoRetenue({ ...e, source: 'horametre' }, 80)).toBe(80);
  });

  it('bilan nul démenti par le compteur, ou sans compteur : pas cru, on se replie', () => {
    expect(estimerConsoJour({ ...base, bilanCuveJour: 0 }).source).toBe('horametre'); // 4 h/j au compteur
    expect(estimerConsoJour({ ...base, releves: [], bilanCuveJour: 0 }).source).toBe('theorique');
  });

  it('groupe à l\'arrêt : pas de rupture, sauf si la cuve est déjà vide', () => {
    expect(autonomieDe(800, 0)).toBeNull();
    expect(autonomieDe(30, 0)).toBe(0);
    expect(autonomieDe(800, 40)).toBe(20);
  });

  it('l\'autonomie ne compte que le gasoil au-dessus du robinet', () => {
    expect(autonomieDe(169, 10, 69)).toBe(10);
    expect(autonomieDe(60, 10, 69)).toBe(0);  // 60 L dans la cuve, aucun pour le groupe
    expect(autonomieDe(200, 0, 280)).toBe(0); // groupe à l'arrêt, cuve sous le robinet
    expect(autonomieDe(300, 0, 280)).toBeNull();
  });

  it('à livrer : rupture dans l\'horizon, ou cuve sous la réserve même avec une longue autonomie', () => {
    expect(niveauCuveDe(280, 280, 400)).toBe('SOUS_ROBINET');
    expect(niveauCuveDe(390, 280, 400)).toBe('SOUS_RESERVE');
    expect(niveauCuveDe(410, 280, 400)).toBeNull();
    expect(niveauCuveDe(300, 280, 0)).toBeNull(); // réserve désactivée
    expect(estALivrer({ autonomieJours: 60, niveauCuve: 'SOUS_RESERVE' }, 14)).toBe(true);
    expect(estALivrer({ autonomieJours: null, niveauCuve: 'SOUS_RESERVE' }, 14)).toBe(true);
    expect(estALivrer({ autonomieJours: 14, niveauCuve: null }, 14)).toBe(true);
    expect(estALivrer({ autonomieJours: 15, niveauCuve: null }, 14)).toBe(false);
    expect(estALivrer({ autonomieJours: null, niveauCuve: null }, 14)).toBe(false);
  });
});

describe('mediane', () => {
  it('impair, pair, vide', () => {
    expect(mediane([3, 1, 2])).toBe(2);
    expect(mediane([1, 2, 3, 10])).toBe(2.5);
    expect(mediane([])).toBeNull();
  });
});

describe('prioriteAppro', () => {
  it('seuil critique 6 j (cas général) : urgent de 6 à 11 j', () => {
    expect([6, 6.1, 11, 11.1].map((a) => prioriteAppro(a, 6, 5))).toEqual(['CRITIQUE', 'URGENT', 'URGENT', 'A_PLANIFIER']);
  });

  it('seuil critique 8 j (GE permanent) : urgent de 8 à 13 j, la tranche existe', () => {
    expect([8, 8.1, 13, 13.1].map((a) => prioriteAppro(a, 8, 5))).toEqual(['CRITIQUE', 'URGENT', 'URGENT', 'A_PLANIFIER']);
  });

  it('marge à 0 : plus de tranche urgente ; cuve vide critique', () => {
    expect(prioriteAppro(6.1, 6, 0)).toBe('A_PLANIFIER');
    expect(prioriteAppro(0, 6, 5)).toBe('CRITIQUE');
  });
});

describe('tournées par pas de 1 000 L', () => {
  const quantites = (t: ReturnType<typeof suggestTournees>) => t.flatMap((x) => x.sites.map((s) => s.quantite)).sort((a, b) => b - a);

  it('arrondit chaque site au millier inférieur, totaux compris', () => {
    const t = suggestTournees([site({ quantiteRecommandee: 2740 }), site({ quantiteRecommandee: 3999 }), site({ quantiteRecommandee: 1000 })], 10000, 1000);
    expect(quantites(t)).toEqual([3000, 2000, 1000]);
    expect(t[0].total).toBe(6000);
  });

  it('camion de capacité non ronde : parts multiples de 1 000, jamais au-delà du camion', () => {
    const t = suggestTournees([site({ quantiteRecommandee: 20300 })], 16500, 1000);
    expect(quantites(t)).toEqual([16000, 4000]);
  });

  it('besoin sous 1 000 L ou cuve non renseignée : hors tournée, mais signalé', () => {
    const sites = [
      site({ nom: 'Petit', quantiteRecommandee: 999 }),
      site({ nom: 'Sans cuve', quantiteRecommandee: 5000, capaciteCuve: null }),
      site({ nom: 'Plein', quantiteRecommandee: 0 }),
    ];
    expect(suggestTournees(sites, 10000, 1000)).toHaveLength(0);
    expect(sitesHorsTournees(sites, 1000).map((h) => [h.nom, h.motif])).toEqual([['Petit', 'SOUS_PAS'], ['Sans cuve', 'SANS_CUVE']]);
  });
});

describe('tournées avec la flotte réelle', () => {
  const FLOTTE = [15000, 19000, 16000];
  const ici = (i: number) => ({ latitude: 6.1 + i / 1000, longitude: 1.2 });

  it('chaque camion part à son tour, sans dépasser sa citerne ni perdre de gasoil', () => {
    const sites = Array.from({ length: 24 }, (_, i) => site({ quantiteRecommandee: 4000, latitude: 6 + (i % 5) / 10, longitude: 1 + i / 20 }));
    const t = suggestTournees(sites, FLOTTE, 1000);
    expect(t.every((x) => x.total <= x.capacite)).toBe(true);
    expect(t.reduce((s, x) => s + x.total, 0)).toBe(96000);
    const parCiterne = FLOTTE.map((c) => t.filter((x) => x.capacite === c).length);
    expect(Math.max(...parCiterne) - Math.min(...parCiterne)).toBeLessThanOrEqual(1);
  });

  it('un besoin que seule la grande citerne porte part en un seul voyage', () => {
    const t = suggestTournees([site({ quantiteRecommandee: 2000, region: 'Kara' }), site({ quantiteRecommandee: 18000, capaciteCuve: 20000 })], FLOTTE, 1000);
    expect(t.flatMap((x) => x.sites).every((s) => s.nbPassages === undefined)).toBe(true);
    expect(t.find((x) => x.total === 18000)?.capacite).toBe(19000);
  });

  it('un reliquat de région prend le plus petit camion en attente', () => {
    const t = suggestTournees([site({ region: 'Kara', quantiteRecommandee: 3000 }), site({ region: 'Savanes', quantiteRecommandee: 9000 })], FLOTTE, 1000);
    expect(t.map((x) => [x.total, x.capacite]).sort()).toEqual([[3000, 15000], [9000, 16000]]);
  });

  it('les tournées les plus urgentes passent devant, avec leurs sites critiques', () => {
    const t = suggestTournees([
      site({ region: 'Kara', quantiteRecommandee: 9000, joursAvantLivraison: 6 }),
      { ...site({ region: 'Savanes', quantiteRecommandee: 2000, joursAvantLivraison: -1, dateLivraisonCible: '2026-12-23T00:00:00.000Z' }), priorite: 'CRITIQUE' },
    ], FLOTTE, 1000);
    expect(t.map((x) => [x.region, x.nbCritiques, x.livrerAvant])).toEqual([['Savanes', 1, '2026-12-23T00:00:00.000Z'], ['Kara', 0, null]]);
  });

  it('complète avec les sites proches, le plus tôt à sec d\'abord, sans déborder', () => {
    const du = site({ quantiteRecommandee: 11000, ...ici(0) });
    const candidats = [
      site({ nom: 'Tard', autonomieJours: 27, ...ici(1) }),
      site({ nom: 'Tôt', autonomieJours: 16, capaciteCuve: 5000, stockActuel: 2600, quantiteRecommandee: 4900, ...ici(2) }),
      site({ nom: 'Loin', autonomieJours: 15, latitude: 6.6, longitude: 1.2 }),
      site({ nom: 'Autre région', region: 'Kara', autonomieJours: 15, ...ici(3) }),
      site({ nom: 'Pleine', autonomieJours: 15, capaciteCuve: 3000, stockActuel: 2100, ...ici(4) }),
    ];
    const [t] = suggestTournees([du], [15000], 1000, { candidats, detourMaxKm: 15 });
    const comp = t.sites.filter((s) => s.complement).map((s) => [s.nom, s.quantite]).sort();
    // Tôt : la place du jour (2 400 L), pas les 4 900 L recommandés à terme. Tard : le reste du camion.
    expect(comp).toEqual([['Tard', 2000], ['Tôt', 2000]]);
    expect([t.total, t.complement, t.tauxRemplissage]).toEqual([15000, 4000, 100]);
  });

  it('un site ne complète qu\'un seul camion, et rien ne part sans site à livrer', () => {
    const candidats = [site({ nom: 'C', autonomieJours: 20, capaciteCuve: 2000, ...ici(1) })];
    const t = suggestTournees([site({ quantiteRecommandee: 9000, ...ici(0) }), site({ quantiteRecommandee: 9000, ...ici(2) })], [10000 + 2000], 1000, { candidats, detourMaxKm: 15 });
    expect(t.flatMap((x) => x.sites).filter((s) => s.nom === 'C')).toHaveLength(1);
    expect(suggestTournees([], FLOTTE, 1000, { candidats, detourMaxKm: 15 })).toEqual([]);
  });

  it('jamais plus d\'arrêts que la limite, compléments compris ; 19 par défaut', () => {
    const dus = Array.from({ length: 25 }, (_, i) => site({ quantiteRecommandee: 1000, ...(i < 20 ? ici(i) : {}) }));
    const arrets = (t: ReturnType<typeof suggestTournees>) => t.map((x) => x.sites.length).sort((a, b) => b - a);
    expect(arrets(suggestTournees(dus, [30000], 1000))).toEqual([19, 6]);
    const candidats = [30, 31, 32].map((i) => site({ autonomieJours: 20, capaciteCuve: 1000, ...ici(i) }));
    const t = suggestTournees(dus.slice(0, 4), [30000], 1000, { candidats, detourMaxKm: 15 }, 5);
    expect([arrets(t), t[0].complement]).toEqual([[5], 1000]);
    expect(arrets(suggestTournees(dus, [30000], 1000, undefined, Infinity))).toEqual([25]);
  });

  it('candidats : tour proche, cuve et GPS connus, rien de déjà prévu', () => {
    const prevue = { litres: 2000, date: null, bons: ['BR-1'], brouillon: true, apresRupture: false };
    const l = [
      site({ nom: 'Dû', autonomieJours: 14, ...ici(0) }), site({ nom: 'Réserve', autonomieJours: 20, niveauCuve: 'SOUS_RESERVE', ...ici(0) }),
      site({ nom: 'Bon', autonomieJours: 28, ...ici(0) }), site({ nom: 'Lointain', autonomieJours: 29, ...ici(0) }),
      site({ nom: 'Arrêté', autonomieJours: null, ...ici(0) }), site({ nom: 'Sans GPS', autonomieJours: 20 }),
      site({ nom: 'Sans cuve', autonomieJours: 20, capaciteCuve: null, ...ici(0) }), site({ nom: 'Prévu', autonomieJours: 20, livraisonPrevue: prevue, ...ici(0) }),
    ];
    expect(candidatsComplement(l, 14, 14).map((s) => s.nom)).toEqual(['Bon']);
    expect(candidatsComplement(l, 14, 0)).toEqual([]);
  });
});

describe('livraisons déjà prévues', () => {
  const maintenant = new Date('2026-12-20T10:00:00Z');
  const j = (iso: string) => new Date(iso);
  const ligne = (p: Partial<LignePrevueLite>): LignePrevueLite => ({
    ligneId: p.ligneId ?? 'l1', siteId: p.siteId ?? 'A', prevu: p.prevu ?? 3000, livre: p.livre ?? 0,
    numeroBL: p.numeroBL ?? 'BL-1', dateChargement: p.dateChargement ?? j('2026-12-21T00:00:00Z'),
    creeLe: p.creeLe ?? j('2026-12-19T08:00:00Z'), brouillon: p.brouillon ?? false,
  });

  it('additionne le reste attendu par site et garde la date de chargement la plus proche', () => {
    const m = livraisonsPrevuesParSite([
      ligne({ ligneId: 'l1', prevu: 3000, livre: 1000, numeroBL: 'BL-1', dateChargement: j('2026-12-22T00:00:00Z') }),
      ligne({ ligneId: 'l2', prevu: 2000, numeroBL: 'BL-2', dateChargement: j('2026-12-21T00:00:00Z') }),
    ], new Map(), maintenant);
    expect(m.get('A')).toEqual({ litres: 4000, date: '2026-12-21T00:00:00.000Z', bons: ['BL-1', 'BL-2'], brouillon: false });
  });

  it('un brouillon compte, sans date (la sienne est fabriquée)', () => {
    const m = livraisonsPrevuesParSite([ligne({ brouillon: true, numeroBL: 'BR-1' })], new Map(), maintenant);
    expect(m.get('A')).toMatchObject({ litres: 3000, date: null, brouillon: true });
  });

  it('bon de plus de 15 jours jamais livré : présumé abandonné, ne masque plus le besoin', () => {
    const m = livraisonsPrevuesParSite([ligne({ dateChargement: j('2026-12-01T00:00:00Z') })], new Map(), maintenant);
    expect(m.size).toBe(0);
  });

  it('dépotage non rattaché depuis le chargement : déjà dans le stock, pas compté deux fois', () => {
    const depots = new Map([['A', [{ date: j('2026-12-21T09:00:00Z'), ligneLivraisonId: null }]]]);
    expect(livraisonsPrevuesParSite([ligne({})], depots, maintenant).size).toBe(0);
    // Rattaché à la ligne : déjà déduit par le livré, le reste compte.
    const rattache = new Map([['A', [{ date: j('2026-12-21T09:00:00Z'), ligneLivraisonId: 'l1' }]]]);
    expect(livraisonsPrevuesParSite([ligne({ livre: 1000 })], rattache, maintenant).get('A')?.litres).toBe(2000);
    // Rattaché à un AUTRE bon : ce camion-ci reste attendu.
    const autre = new Map([['A', [{ date: j('2026-12-21T09:00:00Z'), ligneLivraisonId: 'l9' }]]]);
    expect(livraisonsPrevuesParSite([ligne({})], autre, maintenant).get('A')?.litres).toBe(3000);
    // Antérieur au chargement : sans rapport.
    const avant = new Map([['A', [{ date: j('2026-12-18T09:00:00Z'), ligneLivraisonId: null }]]]);
    expect(livraisonsPrevuesParSite([ligne({})], avant, maintenant).size).toBe(1);
  });

  it('ligne soldée : rien', () => {
    expect(livraisonsPrevuesParSite([ligne({ livre: 3000 })], new Map(), maintenant).size).toBe(0);
  });

  it('besoin couvert par un camion prévu : hors tournée, signalé à part', () => {
    const prevue = { litres: 4000, date: '2026-12-21T00:00:00.000Z', bons: ['BL-1'], brouillon: false, apresRupture: false };
    const sites = [site({ nom: 'Couvert', quantiteRecommandee: 0, livraisonPrevue: prevue }), site({ nom: 'Reste', quantiteRecommandee: 2000, livraisonPrevue: prevue })];
    expect(suggestTournees(sites, 10000, 1000).flatMap((t) => t.sites.map((s) => [s.nom, s.quantite]))).toEqual([['Reste', 2000]]);
    expect(sitesHorsTournees(sites, 1000)).toEqual([expect.objectContaining({ nom: 'Couvert', motif: 'DEJA_PREVU', prevu: 4000 })]);
    // Reliquat d'arrondi (sous 1 000 L) : couvert, et non « besoin trop petit ».
    const reliquat = [site({ quantiteRecommandee: 740, livraisonPrevue: prevue })];
    expect(sitesHorsTournees(reliquat, 1000)[0].motif).toBe('DEJA_PREVU');
  });
});
