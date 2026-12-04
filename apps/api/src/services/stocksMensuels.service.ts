import { prisma } from '../config/database';
import { signeMouvement } from './mouvementsCarburant.service';
import { haussesDuMois, HausseSansLivraison, litresManquants } from './livraisonsManquantes.service';

/**
 * BILAN MENSUEL DES STOCKS CARBURANT — méthode validée avec l'exploitant le
 * 07/09/2026 sur 4 mois de relevés terrain (voir le fichier d'étude
 * stocks-mensuels-v2.xlsx) :
 *
 *  - RYTHME = bilan matière « H1 » : fenêtre du dernier relevé de cuve du mois
 *    au dernier relevé antérieur, ÉLARGIE vers l'arrière si < 10 jours (une
 *    fenêtre courte extrapolée au mois amplifie n'importe quel accident) ;
 *    conso/j = (niveau₁ + livraisons − niveau₂) / jours. Il sert au débit L/h,
 *    à la contre-épreuve et à l'estimation d'une frontière encore sans relevé.
 *  - STOCKS AUX FRONTIÈRES : UNE seule valeur par changement de mois (voir
 *    `stockFrontiere`), la fin de M et le début de M+1 sont le même chiffre.
 *    Chaque mois la recalculait auparavant avec SA conso/j : le même instant
 *    recevait deux valeurs, écart de (conso/j M+1 − conso/j M) × jours sans
 *    relevé - des centaines de litres, sur presque tous les sites.
 *  - JAUGES DE DÉPOTAGE : les niveaux avant/après livraison servent aussi de
 *    points pour ces frontières (`niveauxFrontieres`), pas pour le rythme.
 *  - CONSO DU MOIS = début + livraisons + mouvements − fin, sur les valeurs
 *    publiées : le bilan boucle au litre, et les mois s'additionnent.
 *  - PROVISOIRE : tant qu'aucun relevé n'existe après la fin du mois, sa fin
 *    est une estimation (`provisoire`) ; le premier relevé suivant la fixe.
 *  - GARDES : delta d'index GE rejeté si négatif ou > 25 h/j (compteur
 *    changé/aberrant) ; L/h publié seulement dans [0,5 – 60] — hors plage,
 *    l'index ment (bloqué) et le site est signalé.
 *  - CONTRE-ÉPREUVE vol/fuite : « gasoil non expliqué » = conso mesurée −
 *    (débit lissé du site × heures GE de la fenêtre), publié si > 200 L ET
 *    > 1,5× l'attendu. La prémisse « débit constant » ne tient pas assez
 *    (CV médian 36 %) pour REMPLACER le bilan matière — elle le CONTRÔLE.
 */

export interface ReleveStockLite {
  date: Date;
  volume: number | null;      // niveau de cuve (L)
  index: number | null;       // index heures GE (compteur)
  groupeId: string | null;
}
/** `annonce` : volume DÉCLARÉ au BL ou bordereau pour ce dépotage (null si non saisi). */
export interface LivraisonLite { date: Date; litres: number; annonce?: number | null }
/**
 * Mouvement de cuve DÉJÀ SIGNÉ (transfert entrant +, sortant et purge −).
 * Sans lui, un transfert ou une purge - du gasoil qui quitte la cuve sans
 * jamais passer par le moteur - se lisait comme de la consommation. Le rapport
 * mensuel gonflait donc la conso du site vidé, et sa contre-épreuve vol/fuite
 * accusait un site dont le carburant avait simplement été déplacé.
 */
export interface MouvementLite { date: Date; litres: number }

export interface LigneStockMensuel {
  siteId: string;
  site: string;
  region: string;
  stockDebut: number;
  stockFin: number;
  livraisons: number;
  /** Transferts nets − purges du mois (signés). */
  mouvements: number;
  /** Début + livraisons + mouvements − fin. Null si négative (jauge à vérifier). */
  conso: number | null;
  consoJour: number | null;
  /** Conso du mois au rythme de la fenêtre H1 (méthode du 07/09/2026) : base de la contre-épreuve. */
  consoFenetre: number | null;
  /** Aucun relevé après la fin du mois : la fin (et donc la conso) reste une estimation. */
  provisoire: boolean;
  debitLh: number | null;
  gasoilInexplique: number | null;
  fenetreJours: number;
  drapeaux: string[];
  /** Hausses de jauge sans livraison révélées dans le mois (voir livraisonsManquantes.service). */
  hausses: HausseSansLivraison[];
  /** Litres probablement livrés sans être enregistrés : la conso du mois est sous-estimée d'autant. JAMAIS ajoutés à la conso. */
  livraisonManquante: number;
  /** Volume DÉCLARÉ au BL/bordereau pour les livraisons du mois (null : aucune livraison). Information, n'entre pas dans le bilan. */
  livraisonsDeclarees: number | null;
  /** Livraisons du mois sans volume déclaré : la somme déclarée est alors partielle. */
  livraisonsSansDeclaration: number;
  /** Mesuré − déclaré sur les seules livraisons qui ont une déclaration (null : aucune). Négatif = moins reçu que déclaré. */
  ecartDeclare: number | null;
}

const JOUR_MS = 86_400_000;
const FENETRE_MIN_J = 10;
const VOLUME_MAX_PLAUSIBLE = 5000;

const sommeEvts = (evts: Array<{ date: Date; litres: number }>, a: Date, b: Date) =>
  evts.reduce((s, e) => (e.date > a && e.date <= b ? s + e.litres : s), 0);
const sommeLivraisons = sommeEvts;

/** Deltas d'heures GE valides d'une fenêtre : par groupe, rejetés si négatifs
 *  ou > 25 h/j — puis sommés (un site multi-GE cumule ses moteurs). */
function heuresFenetre(releves: ReleveStockLite[], a: Date, b: Date): number | null {
  const parGroupe = new Map<string, { t: number; index: number }[]>();
  for (const r of releves) {
    if (r.index == null || r.date < a || r.date > b) continue;
    const k = r.groupeId ?? '_';
    const arr = parGroupe.get(k) ?? [];
    arr.push({ t: r.date.getTime(), index: r.index });
    parGroupe.set(k, arr);
  }
  let total = 0;
  let vu = false;
  for (const pts of parGroupe.values()) {
    pts.sort((x, y) => x.t - y.t);
    const premier = pts[0];
    const dernier = pts[pts.length - 1];
    if (pts.length < 2) continue;
    const dh = dernier.index - premier.index;
    const dj = (dernier.t - premier.t) / JOUR_MS;
    if (dh < 0 || dj <= 0 || dh / dj > 25) continue;
    total += dh;
    vu = true;
  }
  return vu ? total : null;
}

/** Débit lissé (L/h) du site : médiane des débits mesurés sur les intervalles
 *  valides de TOUTE la période fournie — constante de contrôle, pas de mesure. */
export function debitLisse(releves: ReleveStockLite[], livraisons: LivraisonLite[], mouvements: MouvementLite[] = []): number | null {
  const niveaux = releves.filter((r) => r.volume != null).sort((a, b) => a.date.getTime() - b.date.getTime());
  const debits: number[] = [];
  for (let i = 1; i < niveaux.length; i++) {
    const r1 = niveaux[i - 1];
    const r2 = niveaux[i];
    const jours = (r2.date.getTime() - r1.date.getTime()) / JOUR_MS;
    if (jours < 1) continue;
    const conso = r1.volume! + sommeEvts(livraisons, r1.date, r2.date)
      + sommeEvts(mouvements, r1.date, r2.date) - r2.volume!;
    if (conso <= 0) continue;
    const heures = heuresFenetre(releves, r1.date, r2.date);
    if (heures == null || heures <= 0) continue;
    const lh = conso / heures;
    if (lh >= 0.5 && lh <= 60) debits.push(lh);
  }
  if (debits.length < 2) return null;
  debits.sort((a, b) => a - b);
  const m = Math.floor(debits.length / 2);
  return debits.length % 2 ? debits[m] : (debits[m - 1] + debits[m]) / 2;
}

/**
 * Jauges relevées à un dépotage, AVANT et APRÈS livraison : deux niveaux
 * mesurés à une date connue, que le terrain saisit déjà.
 */
export interface JaugeDepotageLite { date: Date; litres: number; avant: number | null; apres: number | null }

/** Écart toléré entre (après − avant) et le volume livré pour croire les jauges. */
const TOLERANCE_JAUGE_DEPOTAGE_L = 50;

/**
 * Jauges avant/après d'un dépotage CRÉDIBLES : toutes deux saisies, dans
 * l'ordre, plausibles, et leur différence égale au volume livré (à 50 L près).
 * Règle partagée avec le stock courant (stockCourant.service).
 */
export function jaugeDepotageCredible(j: JaugeDepotageLite): boolean {
  if (j.avant == null || j.apres == null) return false;
  if (j.avant < 0 || j.apres < j.avant || j.apres > VOLUME_MAX_PLAUSIBLE) return false;
  return Math.abs(j.apres - j.avant - j.litres) <= TOLERANCE_JAUGE_DEPOTAGE_L;
}

/**
 * Niveaux servant aux FRONTIÈRES : les relevés, plus les jauges de dépotage
 * crédibles. Le niveau « avant » est posé 1 ms avant la livraison, l'« après »
 * à son heure exacte : la livraison tombe ainsi entre les deux, comptée une
 * seule fois. À la même heure, le relevé prime.
 *
 * La fenêtre H1, le débit et la contre-épreuve n'utilisent que les relevés :
 * ajouter des points sans index d'heures couperait leurs intervalles.
 */
export function niveauxFrontieres(releves: ReleveStockLite[], jauges: JaugeDepotageLite[] = []): ReleveStockLite[] {
  const points = releves.filter((r) => r.volume != null && r.volume <= VOLUME_MAX_PLAUSIBLE);
  const prises = new Set(points.map((r) => r.date.getTime()));
  const poser = (date: Date, volume: number) => {
    if (prises.has(date.getTime())) return;
    prises.add(date.getTime());
    points.push({ date, volume, index: null, groupeId: null });
  };
  for (const j of jauges) {
    if (!jaugeDepotageCredible(j)) continue;
    poser(new Date(j.date.getTime() - 1), j.avant!);
    poser(j.date, j.apres!);
  }
  return points.sort((a, b) => a.date.getTime() - b.date.getTime());
}

type SourceFrontiere = 'MESURE' | 'INTERPOLE' | 'ESTIME' | 'RUPTURE' | 'REPORT';

/**
 * Rythme mesuré JUSTE AVANT un relevé, sur au moins FENETRE_MIN_J jours quand
 * l'historique le permet. Ne dépend que de la série : les deux mois qui se
 * partagent une frontière obtiennent donc le même chiffre.
 */
export function rythmeAvant(
  niveaux: ReleveStockLite[],
  livraisons: LivraisonLite[],
  mouvements: MouvementLite[],
  releve: ReleveStockLite,
): number | null {
  for (let k = niveaux.indexOf(releve) - 1; k >= 0; k--) {
    const precedent = niveaux[k];
    const jours = (releve.date.getTime() - precedent.date.getTime()) / JOUR_MS;
    if (jours < FENETRE_MIN_J && k > 0) continue;
    if (jours < 1) return null;
    const conso = precedent.volume! + sommeEvts(livraisons, precedent.date, releve.date)
      + sommeEvts(mouvements, precedent.date, releve.date) - releve.volume!;
    return conso >= 0 ? conso / jours : null;
  }
  return null;
}

/**
 * Stock à l'instant `t` (un changement de mois), LE MÊME quel que soit le mois
 * qui le demande : c'est ce qui fait que la fin de M égale le début de M+1.
 *
 * Interpolé entre les deux relevés qui ENCADRENT `t`, au rythme réellement
 * mesuré entre eux, flux datés comptés. Sans relevé d'un côté, estimé au
 * `rythme` fourni (fenêtre H1 du mois).
 *
 * Si la jauge REMONTE entre ces deux relevés sans livraison enregistrée, leur
 * rythme n'a pas de sens (RUPTURE) : le GE a pourtant continué de tourner, on
 * prolonge donc le rythme mesuré AVANT. Figer le stock au dernier relevé
 * arrêtait la conso à cette date : en production, un mois tombait de 153 à 3 L.
 * Report brut seulement si aucun rythme n'est connu.
 */
export function stockFrontiere(
  niveaux: ReleveStockLite[],
  livraisons: LivraisonLite[],
  mouvements: MouvementLite[],
  t: Date,
  rythme: number | null,
): { litres: number; source: SourceFrontiere } {
  const flux = (a: Date, b: Date) => sommeEvts(livraisons, a, b) + sommeEvts(mouvements, a, b);
  const jours = (a: Date, b: Date) => (b.getTime() - a.getTime()) / JOUR_MS;
  const positif = (v: number) => Math.max(0, v);

  const avant = [...niveaux].reverse().find((r) => r.date <= t);
  const apres = niveaux.find((r) => r.date > t);

  if (avant && avant.date.getTime() === t.getTime()) return { litres: avant.volume!, source: 'MESURE' };
  if (avant && apres) {
    const consoEntre = avant.volume! + flux(avant.date, apres.date) - apres.volume!;
    const base = avant.volume! + flux(avant.date, t);
    if (consoEntre < 0) {
      const avantRupture = rythmeAvant(niveaux, livraisons, mouvements, avant);
      return avantRupture == null
        ? { litres: positif(base), source: 'REPORT' }
        : { litres: positif(base - avantRupture * jours(avant.date, t)), source: 'RUPTURE' };
    }
    return { litres: positif(base - (consoEntre / jours(avant.date, apres.date)) * jours(avant.date, t)), source: 'INTERPOLE' };
  }
  if (avant) {
    const base = avant.volume! + flux(avant.date, t);
    return rythme == null
      ? { litres: positif(base), source: 'REPORT' }
      : { litres: positif(base - rythme * jours(avant.date, t)), source: 'ESTIME' };
  }
  const base = apres!.volume! - flux(t, apres!.date);
  return rythme == null
    ? { litres: positif(base), source: 'REPORT' }
    : { litres: positif(base + rythme * jours(t, apres!.date)), source: 'ESTIME' };
}

/** Cœur pur de la méthode : bilan d'UN site pour UN mois. */
export function bilanMensuelSite(opts: {
  releves: ReleveStockLite[];       // relevés GE du site (niveaux + index), TOUTE la série : ceux d'après le mois encadrent sa fin
  livraisons: LivraisonLite[];
  mouvements?: MouvementLite[];     // transferts et purges validés, déjà signés
  jauges?: JaugeDepotageLite[];     // jauges avant/après des dépotages : précisent les frontières
  annee: number;
  mois: number;                     // 1-12
}): Omit<LigneStockMensuel, 'siteId' | 'site' | 'region' | 'hausses' | 'livraisonManquante' | 'livraisonsDeclarees' | 'livraisonsSansDeclaration' | 'ecartDeclare'> | null {
  const { annee, mois } = opts;
  const mvts = opts.mouvements ?? [];
  const premier = new Date(Date.UTC(annee, mois - 1, 1));
  const suivant = new Date(Date.UTC(annee, mois, 1));
  const nbJours = Math.round((suivant.getTime() - premier.getTime()) / JOUR_MS);

  const niveaux = opts.releves
    .filter((r) => r.volume != null && r.volume <= VOLUME_MAX_PLAUSIBLE)
    .sort((a, b) => a.date.getTime() - b.date.getTime());
  const duMois = niveaux.filter((r) => r.date >= premier && r.date < suivant);
  if (!duMois.length) return null;
  const r2 = duMois[duMois.length - 1];

  const drapeaux: string[] = [];
  const avant = niveaux.filter((r) => r.date < premier);
  let r1: ReleveStockLite;
  if (avant.length) {
    let k = avant.length - 1;
    r1 = avant[k];
    while ((r2.date.getTime() - r1.date.getTime()) / JOUR_MS < FENETRE_MIN_J && k > 0) {
      k--;
      r1 = avant[k];
    }
    if (k < avant.length - 1) drapeaux.push('fenêtre élargie');
  } else {
    // Pas d'antériorité (site nouveau) : fenêtre intra-mois, dégradée.
    if (duMois.length < 2) return null;
    r1 = duMois[0];
    drapeaux.push('fenêtre intra-mois');
  }
  const fenetreJours = (r2.date.getTime() - r1.date.getTime()) / JOUR_MS;
  if (fenetreJours < 1) return null;
  if (fenetreJours < FENETRE_MIN_J) drapeaux.push(`fenêtre courte (${Math.round(fenetreJours)} j)`);

  const livFenetre = sommeLivraisons(opts.livraisons, r1.date, r2.date);
  // Équation de conservation, mouvements compris : ce qui est sorti de la cuve
  // autrement que par le moteur n'est pas de la consommation.
  const mvtFenetre = sommeEvts(mvts, r1.date, r2.date);
  const consoFenetre = r1.volume! + livFenetre + mvtFenetre - r2.volume!;
  const rythme = consoFenetre >= 0 ? consoFenetre / fenetreJours : null;
  const consoRythme = rythme != null ? rythme * nbJours : null;

  // L/h de la fenêtre + contre-épreuve heures × débit lissé. Le débit lissé
  // s'arrête à la fin du mois : la série contient désormais la suite, et le
  // chiffre d'un mois passé ne doit pas bouger à chaque nouveau relevé.
  let debitLh: number | null = null;
  let gasoilInexplique: number | null = null;
  const heures = heuresFenetre(opts.releves, r1.date, r2.date);
  if (heures != null && heures > 0 && consoFenetre > 0) {
    const brut = consoFenetre / heures;
    if (brut >= 0.5 && brut <= 60) debitLh = brut;
    else drapeaux.push('index incohérent avec la conso - à vérifier');
    const lisse = debitLisse(opts.releves.filter((r) => r.date < suivant), opts.livraisons, mvts);
    if (lisse != null && consoRythme != null) {
      const attendu = (lisse * heures / fenetreJours) * nbJours;
      const ecart = consoRythme - attendu;
      if (ecart > 200 && consoRythme > 1.5 * attendu) {
        gasoilInexplique = Math.round(ecart);
        drapeaux.push('gasoil non expliqué par la marche du GE');
      }
    }
  }

  const points = niveauxFrontieres(opts.releves, opts.jauges);
  const debut = stockFrontiere(points, opts.livraisons, mvts, premier, rythme);
  const fin = stockFrontiere(points, opts.livraisons, mvts, suivant, rythme);
  if (debut.source === 'REPORT' || fin.source === 'REPORT') drapeaux.push('frontière en report brut - jauge à vérifier');
  if (debut.source === 'RUPTURE' || fin.source === 'RUPTURE') drapeaux.push('jauge en hausse sans livraison enregistrée - à vérifier');

  // Sur les valeurs PUBLIÉES : le lecteur refait l'opération et tombe juste.
  const stockDebut = Math.round(debut.litres);
  const stockFin = Math.round(fin.litres);
  const livraisons = Math.round(sommeLivraisons(opts.livraisons, premier, suivant));
  const mouvements = Math.round(sommeEvts(mvts, premier, suivant));
  const bilan = stockDebut + livraisons + mouvements - stockFin;
  const conso = bilan >= 0 ? bilan : null;
  if (conso == null) drapeaux.push('conso négative - jauge ou livraison à vérifier');
  else if (rythme == null) drapeaux.push('niveau en hausse sur la fenêtre - jauge ou livraison à vérifier');

  return {
    stockDebut,
    stockFin,
    livraisons,
    mouvements,
    conso,
    // Sur les litres exacts : un arrondi d'1 L fausserait la moyenne journalière.
    consoJour: conso != null
      ? Math.round(((debut.litres + sommeEvts(opts.livraisons, premier, suivant) + sommeEvts(mvts, premier, suivant) - fin.litres) / nbJours) * 10) / 10
      : null,
    consoFenetre: consoRythme != null ? Math.round(consoRythme) : null,
    provisoire: !points.some((r) => r.date >= suivant),
    debitLh: debitLh != null ? Math.round(debitLh * 100) / 100 : null,
    gasoilInexplique,
    fenetreJours: Math.round(fenetreJours),
    drapeaux,
  };
}

/** Séries carburant d'un site : tout ce dont la méthode a besoin. */
export interface SerieCarburant {
  releves: ReleveStockLite[];
  livraisons: LivraisonLite[];
  mouvements: MouvementLite[];
  jauges?: JaugeDepotageLite[];
}

/**
 * CHARGEUR UNIQUE des séries carburant, partagé par le bilan mensuel et le
 * bilan sur période.
 *
 * TOUTE la série est chargée, sans borne : le débit lissé et l'élargissement
 * de fenêtre vivent de l'antériorité, et la fin d'un mois a besoin du relevé
 * qui le SUIT. Une série tronquée changerait silencieusement le résultat - la
 * fin d'un mois passé sortirait provisoire. Les calculs bornent eux-mêmes ce
 * qu'ils lisent. Charger une fois pour douze mois de courbe évite aussi douze
 * relectures du parc.
 */
export async function chargerSeries(siteIds: string[]): Promise<Map<string, SerieCarburant>> {
  const [releves, depots, mvts] = await Promise.all([
    prisma.releveEnergie.findMany({
      where: { siteId: { in: siteIds }, source: 'GE' },
      select: { siteId: true, dateReleve: true, volumeGasoilLitres: true, indexHeuresGE: true, groupeId: true },
      orderBy: { dateReleve: 'asc' },
    }),
    prisma.depotage.findMany({
      where: { siteId: { in: siteIds } },
      select: { siteId: true, dateDepotage: true, volumeLitres: true, volumeAnnonceLitres: true, stockAvantLitres: true, stockApresLitres: true },
    }),
    // SEULS les mouvements VALIDÉS bougent le stock : une déclaration du
    // terrain encore en attente ne doit pas effacer un écart (même règle que
    // la réconciliation des dépotages).
    prisma.mouvementCarburant.findMany({
      where: {
        siteId: { in: siteIds },
        type: { in: ['TRANSFERT_SORTIE', 'TRANSFERT_ENTREE', 'PURGE'] }, statut: 'VALIDE',
      },
      select: { siteId: true, dateMouvement: true, type: true, volumeLitres: true },
    }),
  ]);

  const series = new Map<string, SerieCarburant>();
  const de = (id: string): SerieCarburant => {
    let s = series.get(id);
    if (!s) { s = { releves: [], livraisons: [], mouvements: [], jauges: [] }; series.set(id, s); }
    return s;
  };
  for (const r of releves) {
    de(r.siteId).releves.push({
      date: r.dateReleve,
      volume: r.volumeGasoilLitres != null ? Number(r.volumeGasoilLitres) : null,
      index: r.indexHeuresGE != null ? Number(r.indexHeuresGE) : null,
      groupeId: r.groupeId,
    });
  }
  for (const d of depots) {
    const serie = de(d.siteId);
    const litres = Number(d.volumeLitres);
    serie.livraisons.push({ date: d.dateDepotage, litres, annonce: d.volumeAnnonceLitres != null ? Number(d.volumeAnnonceLitres) : null });
    (serie.jauges ??= []).push({
      date: d.dateDepotage, litres,
      avant: d.stockAvantLitres != null ? Number(d.stockAvantLitres) : null,
      apres: d.stockApresLitres != null ? Number(d.stockApresLitres) : null,
    });
  }
  for (const m of mvts) {
    if (!m.siteId) continue;
    de(m.siteId).mouvements.push({ date: m.dateMouvement, litres: signeMouvement(m.type) * Number(m.volumeLitres) });
  }
  return series;
}

const SERIE_VIDE: SerieCarburant = { releves: [], livraisons: [], mouvements: [] };

/**
 * Ce qui est ENTRÉ et SORTI de la cuve d'un site pendant un mois calendaire :
 * livraisons et mouvements (transferts, purges), sur la même fenêtre que le
 * bilan mensuel - [1er du mois, 1er du mois suivant[ - et avec le même arrondi.
 *
 * Ces flux viennent de la LOGISTIQUE, ils sont connus même quand le stock ne
 * l'est pas : un site sans relevé de cuve dans le mois n'a pas de bilan
 * (`bilanMensuelSerie` rend null), mais le gasoil qu'il a reçu a bien été livré.
 */
export function fluxDuMois(serie: SerieCarburant | undefined, annee: number, mois: number): { livraisons: number; mouvements: number } {
  const s = serie ?? SERIE_VIDE;
  const premier = new Date(Date.UTC(annee, mois - 1, 1));
  const suivant = new Date(Date.UTC(annee, mois, 1));
  return {
    livraisons: Math.round(sommeLivraisons(s.livraisons, premier, suivant)),
    mouvements: Math.round(sommeEvts(s.mouvements, premier, suivant)),
  };
}

/**
 * LIVRAISONS DÉCLARÉES du mois : ce que le BL ou le bordereau annonçait pour
 * chaque dépotage, sur la même fenêtre que les livraisons mesurées. Pure
 * information : le bilan matière reste fondé sur le volume mesuré au dépotage.
 * L'écart ne compare que des livraisons qui ont une déclaration.
 */
export function livraisonsDeclareesDuMois(serie: SerieCarburant | undefined, annee: number, mois: number):
  Pick<LigneStockMensuel, 'livraisonsDeclarees' | 'livraisonsSansDeclaration' | 'ecartDeclare'> {
  const premier = new Date(Date.UTC(annee, mois - 1, 1));
  const suivant = new Date(Date.UTC(annee, mois, 1));
  const duMois = (serie ?? SERIE_VIDE).livraisons.filter((l) => l.date > premier && l.date <= suivant);
  if (!duMois.length) return { livraisonsDeclarees: null, livraisonsSansDeclaration: 0, ecartDeclare: null };
  const declarees = duMois.filter((l) => l.annonce != null);
  const somme = declarees.reduce((s, l) => s + l.annonce!, 0);
  const mesure = declarees.reduce((s, l) => s + l.litres, 0);
  return {
    livraisonsDeclarees: Math.round(somme),
    livraisonsSansDeclaration: duMois.length - declarees.length,
    ecartDeclare: declarees.length ? Math.round(mesure - somme) : null,
  };
}

/** Déroule la méthode sur les séries déjà chargées. */
export function bilanMensuelSerie(serie: SerieCarburant | undefined, annee: number, mois: number) {
  const s = serie ?? SERIE_VIDE;
  return bilanMensuelSite({ releves: s.releves, livraisons: s.livraisons, mouvements: s.mouvements, jauges: s.jauges, annee, mois });
}

/** Charge les données et déroule la méthode sur tout le parc pour (annee, mois). */
export async function stocksMensuels(opts: { annee: number; mois: number; region?: string }): Promise<LigneStockMensuel[]> {
  const sites = await prisma.site.findMany({
    where: { isActive: true, ...(opts.region ? { region: opts.region } : {}) },
    select: { id: true, nom: true, region: true },
  });
  const series = await chargerSeries(sites.map((s) => s.id));

  const out: LigneStockMensuel[] = [];
  for (const s of sites) {
    const serie = series.get(s.id);
    const bilan = bilanMensuelSerie(serie, opts.annee, opts.mois);
    if (!bilan) continue;
    const hausses = haussesDuMois(serie, opts.annee, opts.mois);
    const drapeaux = hausses.some((h) => h.statut === 'SAISIE')
      ? [...bilan.drapeaux, 'jauge isolée (hausse annulée avant ou après) - saisie à vérifier']
      : bilan.drapeaux;
    out.push({
      siteId: s.id, site: s.nom, region: s.region, ...bilan, drapeaux, hausses, livraisonManquante: litresManquants(hausses),
      ...livraisonsDeclareesDuMois(serie, opts.annee, opts.mois),
    });
  }
  return out.sort((a, b) => a.site.localeCompare(b.site));
}
