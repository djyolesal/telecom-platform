import { alertesDe, colonnesPermises, filtrer, LigneParc, lireFiltres, normaliserEtat, passeFiltre, trier, Valeur } from './vueParc.service';

jest.mock('../config/database', () => ({ prisma: {} }));

const MAINTENANT = new Date('2026-12-17T12:00:00Z');
const ilYA = (j: number) => new Date(MAINTENANT.getTime() - j * 86_400_000).toISOString();
const ligne = (valeurs: Record<string, Valeur>): LigneParc => ({ siteId: String(valeurs.nom), valeurs, alertes: {} });
const admin = colonnesPermises('ADMIN', false);
const noms = (ls: LigneParc[]) => ls.map((l) => l.valeurs.nom);

describe('colonnesPermises', () => {
  const cles = (r: string, p: boolean) => colonnesPermises(r, p).map((c) => c.key);
  it('code du site : ADMIN seul', () => {
    expect(cles('ADMIN', false)).toContain('code');
    expect(cles('MANAGER', false)).not.toContain('code');
  });
  it('prestataire : ni approvisionnement ni contrôle des saisies', () => {
    const c = cles('SUPERVISEUR', true);
    for (const k of ['quantiteALivrer', 'priorite', 'saisiesAVerifier']) expect(c).not.toContain(k);
    expect(c).toContain('dateRupture');
    expect(cles('SUPERVISEUR', false)).toContain('priorite');
  });
  it('clés uniques', () => {
    expect(new Set(cles('ADMIN', false)).size).toBe(admin.length);
  });
});

describe('lireFiltres', () => {
  it('lit plusieurs filtres et écarte les illisibles', () => {
    expect(lireFiltres('autonomie~max~10|dernierDepotage~plusde~30|autonomie~max~abc|inconnue~max~1|nom~max~3|gardien~oui~', admin))
      .toEqual([
        { cle: 'autonomie', op: 'max', valeur: '10' },
        { cle: 'dernierDepotage', op: 'plusde', valeur: '30' },
        { cle: 'gardien', op: 'oui', valeur: '' },
      ]);
  });
  it('une colonne interdite ne se filtre pas (elle se laisserait deviner)', () => {
    expect(lireFiltres('code~contient~LOM', colonnesPermises('MANAGER', false))).toEqual([]);
    expect(lireFiltres('priorite~contient~crit', colonnesPermises('SUPERVISEUR', true))).toEqual([]);
  });
});

describe('passeFiltre', () => {
  const f = (op: string, valeur = '') => ({ cle: 'x', op: op as never, valeur });
  it('« il y a plus de 30 jours » garde aussi les jamais faits', () => {
    expect(passeFiltre(ilYA(31), f('plusde', '30'), MAINTENANT)).toBe(true);
    expect(passeFiltre(ilYA(29), f('plusde', '30'), MAINTENANT)).toBe(false);
    expect(passeFiltre(null, f('plusde', '30'), MAINTENANT)).toBe(true);
  });
  it('« d\'ici 7 jours » comprend une échéance dépassée, pas une date absente', () => {
    expect(passeFiltre(ilYA(-5), f('dans', '7'), MAINTENANT)).toBe(true);
    expect(passeFiltre(ilYA(3), f('dans', '7'), MAINTENANT)).toBe(true);
    expect(passeFiltre(ilYA(-8), f('dans', '7'), MAINTENANT)).toBe(false);
    expect(passeFiltre(null, f('dans', '7'), MAINTENANT)).toBe(false);
  });
  it('une case vide ne vaut pas 0 ; zéro n\'est pas vide', () => {
    expect(passeFiltre(null, f('max', '10'), MAINTENANT)).toBe(false);
    expect(passeFiltre(0, f('max', '10'), MAINTENANT)).toBe(true);
    expect(passeFiltre(0, f('vide'), MAINTENANT)).toBe(false);
  });
  it('texte sans tenir compte des accents', () => {
    expect(passeFiltre('Lomé', f('contient', 'lome'), MAINTENANT)).toBe(true);
  });
});

describe('filtrer et trier', () => {
  const lignes = [
    ligne({ nom: 'B', region: 'Kara', zone: null, prestataire: 'ALPHA / BETA', autonomie: 12 }),
    ligne({ nom: 'A', region: 'Kara', zone: 'Zone 1', prestataire: 'ALPHABET', autonomie: null }),
    ligne({ nom: 'C', region: 'Centrale', zone: 'Zone 1', prestataire: 'BETA', autonomie: 3 }),
  ];
  it('prestataire exact, jamais par morceau de nom', () => {
    expect(noms(filtrer(lignes, { prestataire: 'ALPHA', filtres: [] }, MAINTENANT))).toEqual(['B']);
  });
  it('« Sans zone » et région se cumulent', () => {
    expect(noms(filtrer(lignes, { zone: 'Sans zone', region: 'Kara', filtres: [] }, MAINTENANT))).toEqual(['B']);
  });
  it('les cases vides restent en fin de liste dans les deux sens', () => {
    expect(noms(trier(lignes, 'autonomie:asc', admin))).toEqual(['C', 'B', 'A']);
    expect(noms(trier(lignes, 'autonomie:desc', admin))).toEqual(['B', 'C', 'A']);
  });
  it('tri absent ou inconnu : par nom', () => {
    expect(noms(trier(lignes, 'inconnu:desc', admin))).toEqual(['A', 'B', 'C']);
  });
});

describe('alertesDe', () => {
  const s = { fraicheurJours: 30, intervalleVidange: 250 };
  it('vidange : orange sous 50 h, rouge dépassée', () => {
    expect(alertesDe({ heuresAvantVidange: 40 }, null, s, MAINTENANT).heuresAvantVidange).toBe('orange');
    expect(alertesDe({ heuresAvantVidange: -5 }, null, s, MAINTENANT).heuresAvantVidange).toBe('rouge');
    expect(alertesDe({ heuresAvantVidange: 120 }, null, s, MAINTENANT).heuresAvantVidange).toBeUndefined();
  });
  it('visite : jamais vu ou plus de 60 j rouge, plus de 30 j orange', () => {
    expect(alertesDe({ joursSansVisite: null }, null, s, MAINTENANT).derniereVisite).toBe('rouge');
    expect(alertesDe({ joursSansVisite: 45 }, null, s, MAINTENANT).derniereVisite).toBe('orange');
    expect(alertesDe({ joursSansVisite: 10 }, null, s, MAINTENANT).derniereVisite).toBeUndefined();
  });
  it('priorité critique : rouge sur stock, autonomie et rupture', () => {
    const a = alertesDe({ joursSansVisite: 1 }, 'CRITIQUE', s, MAINTENANT);
    expect([a.stockEstime, a.autonomie, a.dateRupture]).toEqual(['rouge', 'rouge', 'rouge']);
  });
});

describe('normaliserEtat (vue enregistrée)', () => {
  it('garde les choix valides, dans l\'ordre du catalogue', () => {
    expect(normaliserEtat({ cols: 'autonomie,region,nom', f: 'autonomie~max~14|gardien~oui~', tri: 'dateRupture:desc', region: ' Kara ' }, admin))
      .toEqual({ cols: 'region,autonomie', f: 'autonomie~max~14|gardien~oui~', tri: 'dateRupture:desc', region: 'Kara', zone: '', prestataire: '', energie: '' });
  });
  it('retire ce que l\'auteur ne peut pas voir', () => {
    const e = normaliserEtat({ cols: 'code,region', f: 'code~contient~TG|autonomie~max~5', tri: 'code:asc' }, colonnesPermises('MANAGER', false));
    expect(e).toMatchObject({ cols: 'region', f: 'autonomie~max~5', tri: '' });
  });
  it('contenu illisible : état vide, jamais une exception', () => {
    for (const x of [null, 'abc', 3, { cols: 4, f: {}, tri: [] }]) {
      expect(normaliserEtat(x, admin)).toEqual({ cols: '', f: '', tri: '', region: '', zone: '', prestataire: '', energie: '' });
    }
  });
});
