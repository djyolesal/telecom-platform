import { prisma } from '../config/database';
import { geParams, loadSettings } from '../services/settings.service';
import { logger } from '../utils/logger';
import { heuresJourMesurees, idsGroupes, mediane, rangEnergie, ReleveConsoLite, secouruCEET, theoriqueSite } from '../services/replenishment.service';
import { mouvementsSignesParSite } from '../services/mouvementsCarburant.service';
import { PointStock } from '../services/stockCourant.service';
import { CONSO_MIN_JOURS, cuvesVides, EssaiPrevision, essaisPrevisionSite, faussesAlertes, METHODES_PREV, MethodePrev, resumerPrevisions } from '../services/precisionPrevisions.service';

/**
 * JUSTESSE des prévisions de rupture du réapprovisionnement, sur les données
 * réelles. LECTURE SEULE : rien n'est écrit en base.
 *
 *   node dist/scripts/mesurerPrecisionPrevisions.js 2026-08 2026-12 > precision-previsions.csv
 *
 * Le détail par intervalle entre deux visites (CSV « ; ») sort sur stdout, le
 * résumé sur stderr. Méthode : voir services/precisionPrevisions.service.ts.
 */
const MOIS_ARG = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DAY = 86_400_000;
const LIBELLE: Record<MethodePrev, string> = {
  PLATEFORME: 'Plateforme (calcul corrigé)',
  BILAN_CUVE: 'Candidat : bilan de cuve, 3 intervalles',
  DERNIER_INTERVALLE: 'Repère : conso du dernier intervalle',
  THEORIQUE: 'Repère : formule théorique kVA',
};
const SOURCES: Record<string, string> = { horametre: 'Compteur horaire', historique: 'Historique', regional: 'Régionale', theorique: 'Théorique' };
const DEPENDANCE: Record<number, string> = { 0: '100 % gasoil', 1: 'Hybride GE', 2: 'Solaire', 3: 'Secouru CEET' };
const TRANCHES: Array<[string, number, number]> = [['7 j ou moins', 0, 7], ['7 à 15 j', 7, 15], ['15 à 30 j', 15, 30], ['30 à 45 j', 30, 46]];

function tableau(titre: string, essais: EssaiPrevision[], methodes: readonly MethodePrev[] = METHODES_PREV) {
  if (!essais.length) return;
  console.error(`\n${titre} (${essais.length} intervalles)`);
  console.error(`  ${'méthode'.padEnd(39)}    n | écart médian | à 100 L près |     biais || n (jours) | erreur médiane | à 2 j près | trop optimiste | trop pessimiste`);
  for (const m of methodes) {
    const r = resumerPrevisions(essais, m);
    if (!r) continue;
    const g = `  ${LIBELLE[m].padEnd(39)} ${String(r.n).padStart(4)} | ${String(r.medianeL).padStart(10)} L | ${String(r.a100L).padStart(10)} % | ${String(r.biaisL).padStart(7)} L ||`;
    console.error(r.nJours
      ? `${g} ${String(r.nJours).padStart(9)} | ${String(r.medianeJours).padStart(12)} j | ${String(r.a2Jours).padStart(8)} % | ${String(r.optimiste2Jours).padStart(12)} % | ${String(r.pessimiste2Jours).padStart(13)} %`
      : `${g} ${'0'.padStart(9)} | (consommation trop faible pour compter en jours)`);
  }
}

const cellule = (v: string | number | null) => {
  if (v == null) return '';
  const t = typeof v === 'number' ? String(Math.round(v * 10) / 10).replace('.', ',') : v;
  return /[";\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const jour = (d: Date) => d.toISOString().slice(0, 10);

async function main() {
  const d = MOIS_ARG.exec(process.argv[2] ?? '');
  const f = MOIS_ARG.exec(process.argv[3] ?? '');
  if (!d || !f) throw new Error('Usage : mesurerPrecisionPrevisions AAAA-MM AAAA-MM');
  const depuis = new Date(Date.UTC(Number(d[1]), Number(d[2]) - 1, 1));
  const jusqua = new Date(Date.UTC(Number(f[1]), Number(f[2]), 1));
  if (jusqua <= depuis) throw new Error('Le mois de fin précède le mois de début.');
  // 120 j d'historique pour l'estimation + 45 j pour la visite précédente.
  const lecture = new Date(depuis.getTime() - 170 * DAY);

  const sites = await prisma.site.findMany({
    where: { isActive: true },
    select: {
      id: true, nom: true, region: true, cuveVolumeLitres: true, powerConfig: true, statutGE: true, puissanceGEkva: true,
      groupes: { where: { isActive: true }, select: { id: true, puissanceKva: true, statut: true } },
    },
    orderBy: { nom: 'asc' },
  });
  const ids = sites.map((s) => s.id);
  const [releves, depots, mouvements] = await Promise.all([
    prisma.releveEnergie.findMany({
      where: { siteId: { in: ids }, source: 'GE', dateReleve: { gte: lecture, lt: jusqua } },
      select: { siteId: true, groupeId: true, dateReleve: true, gasoilConsommeLitres: true, volumeGasoilLitres: true, heuresFonctGE: true, indexHeuresGE: true },
      orderBy: { dateReleve: 'asc' },
    }),
    prisma.depotage.findMany({
      where: { siteId: { in: ids }, dateDepotage: { gte: lecture, lt: jusqua } },
      select: { siteId: true, dateDepotage: true, volumeLitres: true },
    }),
    mouvementsSignesParSite(ids, lecture),
  ]);

  const num = (v: unknown) => (v == null ? null : Number(v));
  const parSite = new Map<string, { lite: ReleveConsoLite[]; visites: Map<string, PointStock> }>();
  for (const s of sites) parSite.set(s.id, { lite: [], visites: new Map() });
  for (const r of releves) {
    const e = parSite.get(r.siteId)!;
    e.lite.push({ date: r.dateReleve, groupeId: r.groupeId, conso: num(r.gasoilConsommeLitres), heures: num(r.heuresFonctGE), index: num(r.indexHeuresGE) });
    // Un niveau par jour : le dernier relevé du jour qui porte un volume (multi-GE : un seul le porte).
    if (r.volumeGasoilLitres != null) e.visites.set(jour(r.dateReleve), { date: r.dateReleve, litres: Number(r.volumeGasoilLitres) });
  }
  const evenements = new Map<string, PointStock[]>();
  for (const x of depots) {
    const arr = evenements.get(x.siteId) ?? [];
    arr.push({ date: x.dateDepotage, litres: Number(x.volumeLitres) });
    evenements.set(x.siteId, arr);
  }
  for (const [k, v] of mouvements) evenements.set(k, [...(evenements.get(k) ?? []), ...v]);

  // Médiane régionale des heures de marche, à la date demandée (mise en cache par jour).
  const secourus = sites.filter(secouruCEET);
  const cache = new Map<string, number | null>();
  const heuresRegionAu = (region: string, dt: Date) => {
    const cle = `${region}|${jour(dt)}`;
    if (!cache.has(cle)) {
      const debut = dt.getTime() - 120 * DAY;
      const hs: number[] = [];
      for (const s of secourus) {
        if (s.region !== region) continue;
        const lite = parSite.get(s.id)!.lite.filter((r) => r.date.getTime() >= debut && r.date <= dt);
        const h = heuresJourMesurees(lite, idsGroupes(s));
        if (h != null) hs.push(h);
      }
      cache.set(cle, mediane(hs));
    }
    return cache.get(cle)!;
  };

  // Paramètres réglés par l'administration (débits, heures de secours) : sans
  // eux, on mesurerait le calcul par défaut et non celui de la plateforme.
  // Journal limité aux alertes : une ligne d'information se glisserait dans le CSV.
  logger.level = 'warn';
  await loadSettings();
  const gp = geParams();
  const tous: Array<EssaiPrevision & { site: (typeof sites)[number]; rang: number }> = [];
  const lignes = [[
    'Site', 'Région', 'Dépendance gasoil', 'Visite de départ', 'Visite mesurée', 'Jours', 'Stock au départ (L)', 'Livraisons et mouvements (L)',
    'Stock mesuré (L)', 'Conso réelle (L/j)', 'Conso habituelle du site (L/j)', 'Source de la conso', 'Conso prévue (L/j)', 'Stock prévu (L)', 'Écart (L)', 'Écart (jours)',
    'Conso bilan de cuve (L/j)', 'Stock prévu bilan de cuve (L)', 'Écart bilan de cuve (L)', 'Écart bilan de cuve (jours)',
    'Écart dernier intervalle (jours)', 'Écart théorique (jours)', 'Catégorie',
  ].join(';')];
  for (const s of sites) {
    const e = parSite.get(s.id)!;
    const theo = theoriqueSite(s, gp);
    if (!(theo.consoTheoriqueJour > 0) && !e.lite.some((r) => r.conso)) continue; // pas de GE : hors réappro
    const capacite = s.cuveVolumeLitres != null ? Number(s.cuveVolumeLitres) : null;
    // Jauge impossible (au-delà de la cuve) : écartée, comme dans les stocks mensuels.
    const visites = [...e.visites.values()]
      .filter((v) => v.litres >= 0 && (capacite == null || capacite <= 0 || v.litres <= capacite * 1.1))
      .sort((a, b) => a.date.getTime() - b.date.getTime());
    const rang = rangEnergie(s.powerConfig, s.statutGE);
    const essais = essaisPrevisionSite({
      visites, releves: e.lite, evenements: evenements.get(s.id) ?? [], theorique: theo, groupesActifs: idsGroupes(s),
      heuresRegionAu: (dt) => (secouruCEET(s) ? heuresRegionAu(s.region, dt) : null),
    }, depuis, jusqua);
    for (const x of essais) {
      tous.push({ ...x, site: s, rang });
      const p = x.prevu.PLATEFORME;
      const b = x.prevu.BILAN_CUVE;
      lignes.push([
        s.nom, s.region, DEPENDANCE[rang] ?? '', jour(x.du), jour(x.au), x.jours, x.depart, x.entrees, x.mesure, x.consoReelleJour, x.consoSiteJour,
        SOURCES[x.source] ?? x.source, p.consoJour, p.stockPrevu, p.ecartL, p.ecartJours,
        b.consoJour, b.stockPrevu, b.ecartL, b.ecartJours,
        x.prevu.DERNIER_INTERVALLE.ecartJours, x.prevu.THEORIQUE.ecartJours,
        x.categorie === 'MESURABLE' ? 'mesurable' : x.categorie === 'VIDE_A_LA_MESURE' ? 'cuve vide à la mesure' : x.categorie === 'LIVRAISON_AMBIGUE' ? 'livraison à moins de 24 h d\'une visite' : 'remontée sans livraison enregistrée',
      ].map(cellule).join(';'));
    }
  }
  console.log(lignes.join('\n'));

  const mesurables = tous.filter((x) => x.categorie === 'MESURABLE');
  const ambigus = tous.filter((x) => x.categorie === 'LIVRAISON_AMBIGUE');
  const vides = tous.filter((x) => x.categorie === 'VIDE_A_LA_MESURE');
  const remontees = tous.filter((x) => x.categorie === 'REMONTEE_SANS_LIVRAISON');
  console.error(`Période ${process.argv[2]} à ${process.argv[3]} : ${tous.length} intervalles entre deux visites (${new Set(tous.map((x) => x.site.id)).size} sites).`);
  console.error(`  écartés : ${remontees.length} remontées sans livraison enregistrée (donnée manquante, pas une erreur de prévision), ${ambigus.length} avec une livraison à moins de 24 h d'une visite (heure de saisie incertaine).`);
  console.error('  Écart > 0 : la prévision croyait la cuve plus pleine (optimiste, risque de rupture).');
  console.error(`  Erreur en jours = écart ÷ conso habituelle du site ; sites sous ${CONSO_MIN_JOURS} L/j non comptés en jours.`);
  tableau('Ensemble', mesurables);
  // Les repères ne savent pas prévoir partout : comparaison valable à cas égaux seulement.
  tableau('Comparaison à cas égaux', mesurables.filter((x) => METHODES_PREV.every((m) => x.prevu[m].ecartL != null)));

  // Le but premier : voir venir les cuves vides, sans crier au loup.
  const egaux = tous.filter((x) => x.prevu.PLATEFORME.ecartL != null && x.prevu.BILAN_CUVE.ecartL != null);
  console.error(`\nCuves trouvées vides (50 L ou moins) : ${vides.length}, dont ${vides.filter((x) => x.depart > 50).length} qui ne l'étaient pas à la visite précédente.`);
  console.error('  À cas égaux (les deux méthodes savent prévoir) :');
  for (const m of ['PLATEFORME', 'BILAN_CUVE'] as const) {
    const v = cuvesVides(egaux, m);
    const f = faussesAlertes(egaux, m);
    console.error(`  ${LIBELLE[m].padEnd(39)} ${v.vues} annoncées sur ${v.total} ; ${f.n} fausses alertes sur ${f.sur} cuves non vides`);
  }

  // Comparaison par type de site : le meilleur calcul peut différer.
  const deux = ['PLATEFORME', 'BILAN_CUVE'] as const;
  const comparables = mesurables.filter((x) => deux.every((m) => x.prevu[m].ecartL != null));
  for (const [k, l] of Object.entries(DEPENDANCE)) tableau(`Sites « ${l} », à cas égaux`, comparables.filter((x) => x.rang === Number(k)), deux);
  tableau('Sites à plusieurs groupes, à cas égaux', comparables.filter((x) => x.site.groupes.length > 1), deux);
  for (const [k, l] of Object.entries(SOURCES)) tableau(`Plateforme, conso de source « ${l} »`, mesurables.filter((x) => x.source === k), ['PLATEFORME']);
  for (const [l, a, b] of TRANCHES) tableau(`Plateforme, visite suivante à ${l}`, mesurables.filter((x) => x.jours > a && x.jours <= b), ['PLATEFORME']);
  const mois = [...new Set(mesurables.map((x) => x.au.toISOString().slice(0, 7)))].sort();
  for (const m of mois) tableau(`Plateforme, mois ${m}`, mesurables.filter((x) => x.au.toISOString().startsWith(m)), ['PLATEFORME']);

  // Sites où la plateforme se trompe le plus souvent dans le sens dangereux.
  const parNom = new Map<string, number[]>();
  for (const x of mesurables) {
    const j = x.prevu.PLATEFORME.ecartJours;
    if (j == null) continue;
    parNom.set(x.site.nom, [...(parNom.get(x.site.nom) ?? []), j]);
  }
  const pires = [...parNom].filter(([, v]) => v.length >= 3)
    .map(([nom, v]) => ({ nom, n: v.length, med: mediane(v)! }))
    .filter((x) => x.med >= 2).sort((a, b) => b.med - a.med).slice(0, 15);
  if (pires.length) {
    console.error('\nSites les plus souvent trop optimistes (au moins 3 intervalles, erreur médiane en jours) :');
    for (const p of pires) console.error(`  ${p.nom.padEnd(30)} ${String(Math.round(p.med * 10) / 10).padStart(5)} j sur ${p.n} intervalles`);
  }

  // Les ruptures que rien n'annonçait : à examiner une par une.
  const manquees = cuvesVides(tous).manquees;
  if (manquees.length) {
    const fr = (d: Date) => d.toISOString().slice(0, 10).split('-').reverse().join('/');
    console.error(`\nCuves trouvées vides sans que la plateforme l'annonce (${manquees.length}), des plus récentes aux plus anciennes :`);
    console.error(`  ${'site'.padEnd(30)} trouvée vide | visite d'avant | stock alors | livré entre | prévu à la visite | bilan de cuve`);
    for (const x of [...manquees].sort((a, b) => b.au.getTime() - a.au.getTime())) {
      const L = (v: number | null, k: number) => (v == null ? '?' : `${Math.round(v)} L`).padStart(k);
      console.error(`  ${x.site.nom.padEnd(30)} ${fr(x.au).padStart(12)} | ${fr(x.du).padStart(14)} | ${L(x.depart, 11)} | ${L(x.entrees, 11)} | ${L(x.prevu.PLATEFORME.stockPrevu, 17)} | ${L(x.prevu.BILAN_CUVE.stockPrevu, 13)}`);
    }
  }
}

main()
  .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
