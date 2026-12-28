import { prisma } from '../config/database';
import { env } from '../config/env';
import { calculerStockSite, litresMoisGE, litresParHeureGE } from '../utils/calculator';
import { sansGroupeAAlimenter } from '../utils/coherenceEnergie';
import { getNum, geParams } from './settings.service';
import { memo } from '../utils/memo';
import { mediane } from '../utils/mediane';
import { chargerCuves, litresSousHauteur } from './fondCuve.service';
import { consoBilanCuve, FENETRE_HISTORIQUE_JOURS, SEUIL_VIDE_L, visitesCuve } from './bilanCuve.service';
import { depotageLite, estimerStockAu, stockDepuisMesure } from './stockCourant.service';
import { mouvementsSignesParSite } from './mouvementsCarburant.service';

const n = (v: unknown): number => (v == null ? 0 : Number(v));
const DAY = 86_400_000;

export interface SiteForecast {
  siteId: string; code: string; nom: string; region: string;
  latitude: number | null; longitude: number | null;
  capaciteCuve: number | null;
  /** Stock ESTIMÉ aujourd'hui : dernier stock connu moins la conso écoulée depuis. */
  stockActuel: number;
  /** Dernier stock CONNU (mesure + livraisons et mouvements depuis), comme sur « Stock carburant ». */
  stockMesure: number;
  /** Litres sous le robinet de sortie : dans la cuve, mais pas pour le groupe. */
  fondCuve: number;
  /** Cuve au robinet ou en dessous, ou sous la réserve minimale ; null : ni l'un ni l'autre. */
  niveauCuve: 'SOUS_ROBINET' | 'SOUS_RESERVE' | null;
  consoJour: number;
  consoTheoriqueJour: number;       // attendu selon la config GE
  tendance: 'HAUSSE' | 'STABLE' | 'BAISSE';
  // bilan : litres réellement sortis de la cuve (jauges + livraisons), la source
  // première. Replis : horametre : débit L/h réel × heures de marche mesurées
  // (compteur horaire). historique : EWMA des litres consommés.
  // regional : heures de coupure médianes de la région. theorique : formule kVA.
  source: 'bilan' | 'horametre' | 'historique' | 'regional' | 'theorique';
  derniereMesure: string | null;    // date de la dernière mesure de cuve, relevé ou jauge après livraison (ISO), ou null
  heuresGEJour: number | null;       // temps de marche estimé du GE (h/jour)
  /** Sur le gasoil UTILISABLE (au-dessus du robinet). Null : le groupe n'a pas consommé, aucune rupture à prévoir. */
  autonomieJours: number | null;
  /** Jour où la cuve atteint le robinet ; passée si elle a déjà dû l'atteindre depuis la dernière mesure. */
  dateRupture: string | null;
  dateLivraisonCible: string | null;
  joursAvantLivraison: number | null;
  quantiteRecommandee: number;
  priorite: 'CRITIQUE' | 'URGENT' | 'A_PLANIFIER';
  /** 0 = 100 % gasoil … 3 = secouru CEET (voir rangEnergie). */
  rangEnergie: number;
  /** Gasoil déjà en route ou planifié pour ce site, DÉDUIT de la quantité recommandée. */
  livraisonPrevue: LivraisonPrevue | null;
}

/** Volume encore attendu des camions planifiés ou chargés (brouillons compris). */
export interface LivraisonPrevue {
  litres: number;
  /** Date de chargement annoncée la plus proche ; null si seuls des brouillons (leur date est fabriquée). */
  date: string | null;
  bons: string[];
  brouillon: boolean;
  /** Le camion annoncé arrive après la rupture estimée : il ne suffit pas. */
  apresRupture: boolean;
}

/** Ligne d'un plan de livraison non soldée, telle que lue en base. */
export interface LignePrevueLite {
  ligneId: string;
  siteId: string;
  prevu: number;
  livre: number;
  numeroBL: string;
  dateChargement: Date;
  creeLe: Date;
  brouillon: boolean;
}

/**
 * Au-delà, un bon planifié jamais livré est présumé abandonné : il ne masque
 * plus le besoin. Mieux vaut reproposer un site que le laisser tomber à sec
 * derrière un camion fantôme.
 */
export const AGE_MAX_LIVRAISON_PREVUE_JOURS = 15;

/**
 * Livraisons déjà prévues, par site (fonction pure).
 *
 * Sans elles, un site mis sur un camion restait « à livrer » jusqu'au
 * dépotage et revenait dans les tournées suggérées : deux camions pour une
 * cuve, ou une cuve qui déborde.
 *
 * Reste attendu d'une ligne = prévu − déjà livré. Une ligne n'est plus comptée :
 *  - si son bon (sa création, pour un brouillon) date de plus de 15 jours ;
 *  - si le site a reçu depuis un dépotage rattaché à AUCUN bon : le chauffeur a
 *    sans doute livré sans rattacher, le gasoil est déjà dans le stock et le
 *    compter deux fois masquerait un besoin réel. Un dépotage rattaché à un
 *    autre bon ne dit rien de celui-ci.
 */
export function livraisonsPrevuesParSite(
  lignes: LignePrevueLite[],
  depotagesParSite: Map<string, { date: Date; ligneLivraisonId: string | null }[]>,
  maintenant: Date,
): Map<string, Omit<LivraisonPrevue, 'apresRupture'>> {
  const limite = maintenant.getTime() - AGE_MAX_LIVRAISON_PREVUE_JOURS * DAY;
  const out = new Map<string, Omit<LivraisonPrevue, 'apresRupture'>>();
  for (const l of lignes) {
    const reste = l.prevu - l.livre;
    if (!(reste >= 1)) continue;
    const ref = l.brouillon ? l.creeLe : l.dateChargement;
    if (ref.getTime() < limite) continue;
    const livreSansRattacher = (depotagesParSite.get(l.siteId) ?? [])
      .some((d) => d.date >= ref && d.ligneLivraisonId == null);
    if (livreSansRattacher) continue;
    const cur = out.get(l.siteId) ?? { litres: 0, date: null, bons: [], brouillon: false };
    cur.litres += reste;
    if (!cur.bons.includes(l.numeroBL)) cur.bons.push(l.numeroBL);
    if (l.brouillon) cur.brouillon = true;
    else if (!cur.date || l.dateChargement.toISOString() < cur.date) cur.date = l.dateChargement.toISOString();
    out.set(l.siteId, cur);
  }
  for (const v of out.values()) v.litres = Math.round(v.litres);
  return out;
}

/**
 * Rang de DÉPENDANCE AU GASOIL (ordre validé par l'exploitant, 07/09/2026) :
 * 0 = GE permanent / GE seul (cuve vide → site coupé immédiatement, aucun
 *     secours) ; 1 = hybrides GE (le solaire amortit, pas de secteur) ;
 * 2 = solaires ; 3 = sites secourus par la CEET (cuve vide → risque seulement
 * pendant les coupures secteur). À priorité temporelle égale, le rang le plus
 * bas passe devant — dans la liste comme dans les tournées.
 */
export function rangEnergie(powerConfig: string, statutGE: string | null): number {
  if (statutGE === 'GE_PERMANENT' || powerConfig === 'GE_UNIQUEMENT') return 0;
  if (powerConfig === 'HYBRIDE_GE') return 1;
  if (powerConfig === 'SOLAIRE_UNIQUEMENT') return 2;
  return 3; // CEET_GE, HYBRIDE_CEET_GE, CEET_UNIQUEMENT
}

export interface Tournee {
  region: string;
  // passage/nbPassages : un site dont le besoin dépasse un camion est livré en
  // plusieurs fois (ex. passage 1/2) — plus de troncage silencieux du surplus.
  // complement : site ajouté pour remplir le camion, pas encore à livrer.
  sites: Array<{
    siteId: string; code: string; nom: string; quantite: number; passage?: number; nbPassages?: number;
    complement?: { detourKm: number; autonomieJours: number };
  }>;
  total: number;
  /** Litres ajoutés par les compléments, compris dans `total`. */
  complement: number;
  /** Citerne conseillée : une capacité de la flotte. */
  capacite: number;
  nbCritiques: number;
  /** Date de livraison cible la plus proche parmi les sites à livrer. */
  livrerAvant: string | null;
  distanceKm: number;        // longueur estimée de la tournée (route optimisée)
  tauxRemplissage: number;   // % de la capacité camion utilisée
}

const pasTournee = () => getNum('appro.pasTourneeLitres', 1000);

/** Arrêts qu'un camion peut faire en un voyage ; 0 = sans limite. */
const sitesMaxTournee = () => getNum('appro.sitesMaxParTournee', 19) || Infinity;

/** Arrondi au multiple INFÉRIEUR du pas (pas ≤ 1 : litre près). */
export function auPas(litres: number, pas: number): number {
  return pas > 1 ? Math.floor(litres / pas) * pas : Math.round(litres);
}

/**
 * Pourquoi un site à livrer n'entre dans aucune tournée : pas de capacité de
 * cuve renseignée (le plan de livraison le refuserait), ou besoin inférieur à
 * un pas de livraison. Null : il y entre, ou il n'a besoin de rien.
 */
function motifHorsTournee(f: SiteForecast, pas: number): 'SANS_CUVE' | 'SOUS_PAS' | 'DEJA_PREVU' | null {
  // Besoin couvert par une livraison déjà prévue, à un reliquat inférieur au pas
  // près (les tournées arrondissent en dessous) : à montrer aussi, sinon un site
  // critique « disparaît » des tournées sans explication.
  if (f.livraisonPrevue && auPas(f.quantiteRecommandee, pas) <= 0) return 'DEJA_PREVU';
  if (f.quantiteRecommandee <= 0) return null;
  if (!(f.capaciteCuve != null && f.capaciteCuve > 0)) return 'SANS_CUVE';
  return auPas(f.quantiteRecommandee, pas) <= 0 ? 'SOUS_PAS' : null;
}

/** Sites à livrer laissés hors des tournées, à montrer : un site critique ne doit pas disparaître en silence. */
export function sitesHorsTournees(forecasts: SiteForecast[], pas = pasTournee()) {
  return forecasts.flatMap((f) => {
    const motif = motifHorsTournee(f, pas);
    return motif ? [{
      siteId: f.siteId, nom: f.nom, quantite: f.quantiteRecommandee, priorite: f.priorite, motif,
      ...(motif === 'DEJA_PREVU' ? { prevu: f.livraisonPrevue!.litres, date: f.livraisonPrevue!.date } : {}),
    }] : [];
  });
}

// Demande unitaire ≤ capacité camion (part d'un site, avec son n° de passage).
type Demande = SiteForecast & {
  _part: number; _passage: number; _nbPassages: number;
  _complement?: { detourKm: number; autonomieJours: number };
};
type Chargement = { capacite: number; sites: Demande[] };

/**
 * Découpe chaque besoin en demandes livrables par UN camion : un site nécessitant
 * plus que la capacité génère plusieurs demandes (ex. 15 000 L / camion 10 000 →
 * 10 000 + 5 000). Le surplus n'est plus perdu — il part sur un autre passage.
 *
 * Quantités PAR PAS de `pas` litres (on livre par milliers), arrondies au pas
 * INFÉRIEUR : le besoin remplit déjà la cuve, arrondir au-dessus la ferait
 * déborder. Les sites ainsi écartés sont rendus par `sitesHorsTournees`.
 */
function explodeDemandes(forecasts: SiteForecast[], capacite: number, pas: number): Demande[] {
  const out: Demande[] = [];
  // Part maximale d'un camion, elle aussi multiple du pas (16 500 L → 16 000 L).
  const partMax = auPas(capacite, pas) || capacite;
  for (const f of forecasts) {
    if (motifHorsTournee(f, pas)) continue;
    const besoin = auPas(f.quantiteRecommandee, pas);
    if (besoin <= 0) continue;
    const nb = Math.max(1, Math.ceil(besoin / partMax));
    let reste = besoin;
    for (let i = 0; i < nb; i++) {
      const part = Math.min(reste, partMax);
      reste -= part;
      out.push({ ...f, quantiteRecommandee: part, _part: part, _passage: i + 1, _nbPassages: nb });
    }
  }
  return out;
}

// ── Estimation de la consommation journalière ────────────────────────────────
// Pour un GE secours, la conso dépend de DEUX phénomènes indépendants : le débit
// du moteur (L/h, propre au GE) et le temps de coupure CEET (h/j, propre au site
// et à la saison). On les estime séparément sur les données réelles au lieu de
// supposer 8 h/j et un facteur de charge kVA forfaitaires.

/** Relevé GE minimal pour l'estimation (une ligne = un relevé d'un groupe). */
export interface ReleveConsoLite {
  date: Date;
  groupeId: string | null;
  conso: number | null;   // gasoilConsommeLitres depuis le relevé précédent
  heures: number | null;  // heuresFonctGE déclarées depuis le relevé précédent
  index: number | null;   // indexHeuresGE : compteur horaire cumulatif du GE
}

export interface EstimationConso {
  consoJour: number;
  source: SiteForecast['source'];
  tendance: SiteForecast['tendance'];
  heuresJour: number | null;     // h/j de marche retenues (mesurées ou régionales)
  tauxHoraireLh: number | null;  // débit L/h retenu (réel si mesurable)
}

const EWMA_ALPHA = 0.4;
/** Sous ce temps de marche (h/jour), le groupe est tenu pour à l'arrêt. */
const HEURES_ARRET_JOUR = 0.5;

/** Moyenne pondérée exponentielle, du plus ancien au plus récent. */
function ewmaOf(vals: number[]): number {
  let e = vals[0];
  for (let i = 1; i < vals.length; i++) e = EWMA_ALPHA * vals[i] + (1 - EWMA_ALPHA) * e;
  return e;
}

/**
 * Somme des heures/jour des groupes, SANS les groupes partis.
 *
 * Un GE remplacé ou déplacé garde ses relevés sur le site : ses heures
 * s'ajoutaient à celles de son successeur pendant toute la fenêtre (120 jours).
 * Il est écarté si, à la fois :
 *  - il ne fait plus partie des groupes actifs du site ;
 *  - un groupe actif a été relevé depuis, sans lui (au moins un jour après) ;
 *  - TOUS les groupes actifs ont un rythme mesuré. Tant que le successeur n'a
 *    qu'un relevé, les heures de l'ancien restent la meilleure estimation : les
 *    retirer sous-estimerait la conso, donc annoncerait la rupture trop tard.
 */
function sommeHeuresGroupes(
  groupes: Map<string, { hj: number | null; dernier: number }>,
  actifs?: ReadonlySet<string>,
): number | null {
  const enPlace = [...(actifs ?? [])].map((g) => groupes.get(g));
  const relevePlusTard = Math.max(-Infinity, ...enPlace.map((g) => g?.dernier ?? -Infinity));
  const relaisMesure = enPlace.length > 0 && enPlace.every((g) => g?.hj != null);
  let total = 0;
  let vu = false;
  for (const [id, g] of groupes) {
    if (g.hj == null) continue;
    if (relaisMesure && !actifs!.has(id) && relevePlusTard - g.dernier >= DAY) continue;
    total += g.hj;
    vu = true;
  }
  return vu ? total : null;
}

/** Heures de marche par jour du site : compteur horaire, sinon heures déclarées. */
export function heuresJourMesurees(releves: ReleveConsoLite[], groupesActifs?: ReadonlySet<string>): number | null {
  return heuresJourDepuisIndex(releves, groupesActifs) ?? heuresJourDeclarees(releves, groupesActifs);
}

/**
 * Heures de marche par jour d'après le COMPTEUR HORAIRE : Δindex/Δjours entre
 * relevés consécutifs, EWMA par groupe, sommé sur les groupes du site (le
 * compteur ne ment pas, même quand les litres déclarés sont approximatifs).
 */
export function heuresJourDepuisIndex(releves: ReleveConsoLite[], groupesActifs?: ReadonlySet<string>): number | null {
  const parGroupe = new Map<string, { t: number; index: number }[]>();
  for (const r of releves) {
    if (r.index == null) continue;
    const k = r.groupeId ?? '_';
    const arr = parGroupe.get(k) ?? [];
    arr.push({ t: r.date.getTime(), index: Number(r.index) });
    parGroupe.set(k, arr);
  }
  const parRythme = new Map<string, { hj: number | null; dernier: number }>();
  for (const [id, pts] of parGroupe) {
    pts.sort((a, b) => a.t - b.t);
    const debits: number[] = [];
    for (let i = 1; i < pts.length; i++) {
      const dj = (pts[i].t - pts[i - 1].t) / DAY;
      const dh = pts[i].index - pts[i - 1].index;
      // Rejets : intervalle < 6 h (bruit), index qui recule (remplacement compteur),
      // > 25 h/j (saisie aberrante).
      if (dj >= 0.25 && dh >= 0 && dh / dj <= 25) debits.push(dh / dj);
    }
    parRythme.set(id, { hj: debits.length ? ewmaOf(debits) : null, dernier: pts[pts.length - 1].t });
  }
  return sommeHeuresGroupes(parRythme, groupesActifs);
}

/** Repli : heures déclarées à la clôture (Σ heures ÷ jours couverts, par groupe). */
export function heuresJourDeclarees(releves: ReleveConsoLite[], groupesActifs?: ReadonlySet<string>): number | null {
  const parGroupe = new Map<string, { t: number; heures: number }[]>();
  for (const r of releves) {
    if (r.heures == null || r.heures < 0) continue;
    const k = r.groupeId ?? '_';
    const arr = parGroupe.get(k) ?? [];
    arr.push({ t: r.date.getTime(), heures: Number(r.heures) });
    parGroupe.set(k, arr);
  }
  const parRythme = new Map<string, { hj: number | null; dernier: number }>();
  for (const [id, pts] of parGroupe) {
    pts.sort((a, b) => a.t - b.t);
    const dernier = pts[pts.length - 1].t;
    parRythme.set(id, { hj: null, dernier });
    const span = (dernier - pts[0].t) / DAY;
    if (span < 3) continue; // fenêtre trop courte pour extrapoler
    // Les heures d'un relevé couvrent l'intervalle depuis le précédent → on
    // exclut le premier point (son intervalle est hors fenêtre).
    const somme = pts.slice(1).reduce((s, p) => s + p.heures, 0);
    const hj = somme / span;
    if (hj >= 0 && hj <= 25) parRythme.set(id, { hj, dernier });
  }
  return sommeHeuresGroupes(parRythme, groupesActifs);
}

/**
 * Débit RÉEL par HEURE DE GROUPE : Σ litres ÷ Σ heures de tous les groupes, sur
 * les visites où les deux existent.
 *
 * Les litres sont ceux du SITE (une seule jauge, portée par le relevé d'un seul
 * groupe) : les diviser par les heures de ce seul groupe, pour multiplier
 * ensuite par les heures de TOUS les groupes, doublait la conso d'un site à deux
 * GE. On raisonne donc par visite (relevés à moins de 24 h du premier), et une
 * visite où il manque les heures d'un groupe en service est écartée. Un groupe
 * est « en service » entre son premier et son dernier relevé d'heures : un GE
 * remplacé ne disqualifie pas les visites suivantes.
 */
export function tauxHoraireReel(releves: ReleveConsoLite[]): number | null {
  const tries = [...releves].sort((a, b) => a.date.getTime() - b.date.getTime());
  const service = new Map<string, { debut: number; fin: number }>();
  const visites: { debut: number; fin: number; litres: number | null; heures: Map<string, number> }[] = [];
  for (const r of tries) {
    const t = r.date.getTime();
    let v = visites[visites.length - 1];
    if (!v || t - v.debut >= DAY) { v = { debut: t, fin: t, litres: null, heures: new Map() }; visites.push(v); }
    v.fin = t;
    if (r.conso != null && r.conso >= 0) v.litres = (v.litres ?? 0) + Number(r.conso);
    if (r.heures != null && r.heures >= 0) {
      const g = r.groupeId ?? '_';
      v.heures.set(g, (v.heures.get(g) ?? 0) + Number(r.heures));
      const e = service.get(g);
      if (e) e.fin = t; else service.set(g, { debut: t, fin: t });
    }
  }
  let litres = 0, heures = 0;
  for (const v of visites) {
    if (v.litres == null) continue;
    const complet = [...service].every(([g, e]) => v.heures.has(g) || e.debut > v.fin || e.fin < v.debut);
    const h = [...v.heures.values()].reduce((s, x) => s + x, 0);
    if (!complet || h <= 0) continue;
    litres += v.litres;
    heures += h;
  }
  if (heures < 10) return null; // < 10 h cumulées : trop peu pour un débit fiable
  const taux = litres / heures;
  return taux >= 0.3 && taux <= 100 ? taux : null; // bornes de vraisemblance
}

/**
 * EWMA des litres/jour entre relevés (+ tendance par régression).
 *
 * Les litres sont cumulés jusqu'à couvrir AU MOINS UN JOUR avant d'être ramenés
 * à la journée : deux relevés à quelques minutes d'écart (reprise de saisie,
 * second passage) donnaient sinon des dizaines de milliers de litres par jour.
 */
function consoJourEwma(releves: ReleveConsoLite[]): { consoJour: number; tendance: EstimationConso['tendance'] } | null {
  // Relevés simultanés (un par groupe) : une seule mesure, litres additionnés.
  const parInstant = new Map<number, number>();
  for (const r of releves) {
    if (r.conso == null) continue;
    const t = r.date.getTime();
    parInstant.set(t, (parInstant.get(t) ?? 0) + Number(r.conso));
  }
  const avec = [...parInstant].map(([t, conso]) => ({ t, conso })).sort((a, b) => a.t - b.t);
  if (avec.length < 2) return null;
  const taux: { jour: number; debit: number }[] = [];
  let ref = avec[0].t;
  let cumul = 0;
  for (const r of avec.slice(1)) {
    cumul += r.conso;
    const dj = (r.t - ref) / DAY;
    if (dj < 1) continue;
    taux.push({ jour: (r.t - avec[0].t) / DAY, debit: cumul / dj });
    ref = r.t;
    cumul = 0;
  }
  const positifs = taux.filter((t) => t.debit > 0);
  if (!positifs.length) return null;
  const consoJour = ewmaOf(positifs.map((t) => t.debit));
  let tendance: EstimationConso['tendance'] = 'STABLE';
  if (positifs.length >= 3) {
    const slope = linregSlope(positifs.map((t) => t.jour), positifs.map((t) => t.debit));
    const seuil = consoJour * 0.02; // 2 %/jour
    tendance = slope > seuil ? 'HAUSSE' : slope < -seuil ? 'BAISSE' : 'STABLE';
  }
  return { consoJour, tendance };
}

/**
 * Estimation journalière d'un site, du plus fiable au moins fiable :
 *  0. BILAN DE CUVE : litres sortis entre les jauges (voir bilanCuve.service) ;
 *  1. débit réel × heures mesurées (compteur horaire, sinon heures déclarées) ;
 *  2. EWMA des litres consommés (quand les heures manquent) ;
 *  3. heures mesurées × débit théorique (litres déclarés inexploitables) ;
 *  4. médiane régionale des heures de coupure × débit (réel ou théorique) ;
 *  5. formule théorique kVA (aucune donnée).
 * Seul le bilan peut valoir 0 (le groupe n'a pas tourné) : voir `consoRetenue`.
 */
export function estimerConsoJour(input: {
  releves: ReleveConsoLite[];
  litresParHeureTheorique: number;
  heuresJourTheorique: number;
  heuresJourRegion?: number | null;
  /** Nombre de GE dont `litresParHeureTheorique` est la somme (1 par défaut). */
  nbGroupes?: number;
  /** Groupes actuellement en service sur le site : les heures des autres s'effacent (voir sommeHeuresGroupes). */
  groupesActifs?: ReadonlySet<string>;
  /** Conso du bilan de cuve (consoBilanCuve) ; null : jauges insuffisantes, on se replie. */
  bilanCuveJour?: number | null;
}): EstimationConso {
  const heuresMesurees = heuresJourMesurees(input.releves, input.groupesActifs);
  const taux = tauxHoraireReel(input.releves);
  const ewma = consoJourEwma(input.releves);
  const tendance = ewma?.tendance ?? 'STABLE';

  // Un bilan nul n'est cru que si le compteur horaire le CONFIRME. Sinon (compteur
  // qui avance, ou jamais relevé), c'est plutôt une livraison non saisie qui masque
  // la conso : conclure à l'arrêt sortirait un site actif de la liste à livrer.
  const arretConfirme = heuresMesurees != null && heuresMesurees < HEURES_ARRET_JOUR;
  if (input.bilanCuveJour != null && (input.bilanCuveJour > 0 || arretConfirme)) {
    return { consoJour: input.bilanCuveJour, source: 'bilan', tendance, heuresJour: heuresMesurees, tauxHoraireLh: taux };
  }
  if (heuresMesurees != null && taux != null) {
    return { consoJour: taux * heuresMesurees, source: 'horametre', tendance, heuresJour: heuresMesurees, tauxHoraireLh: taux };
  }
  if (ewma && ewma.consoJour > 0) {
    return { consoJour: ewma.consoJour, source: 'historique', tendance, heuresJour: heuresMesurees, tauxHoraireLh: taux };
  }
  if (heuresMesurees != null && input.litresParHeureTheorique > 0) {
    // Heures cumulées de tous les groupes × débit MOYEN d'un groupe : la somme des
    // débits compterait chaque heure comme si tous les groupes tournaient.
    const debitGroupe = input.litresParHeureTheorique / Math.max(1, input.nbGroupes ?? 1);
    return { consoJour: debitGroupe * heuresMesurees, source: 'horametre', tendance, heuresJour: heuresMesurees, tauxHoraireLh: null };
  }
  if (input.heuresJourRegion != null && input.heuresJourRegion > 0 && input.litresParHeureTheorique > 0) {
    const t = taux ?? input.litresParHeureTheorique;
    return { consoJour: t * input.heuresJourRegion, source: 'regional', tendance, heuresJour: input.heuresJourRegion, tauxHoraireLh: taux };
  }
  return {
    consoJour: input.litresParHeureTheorique * input.heuresJourTheorique,
    source: 'theorique', tendance, heuresJour: null, tauxHoraireLh: null,
  };
}

/**
 * Conso à retenir pour prévoir. Un zéro du BILAN est une mesure : le groupe n'a
 * pas tourné. Un zéro des autres méthodes trahit une donnée absente : on prend
 * alors la formule théorique.
 */
export function consoRetenue(est: EstimationConso, consoTheoriqueJour: number): number {
  return est.source === 'bilan' || est.consoJour > 0 ? est.consoJour : consoTheoriqueJour;
}

/**
 * Autonomie en jours, sur le gasoil au-dessus du robinet (`fond` : litres en
 * dessous, voir fondCuve.service). Groupe à l'arrêt : null, pas de rupture à prévoir - SAUF
 * cuve déjà vide. Le bilan ignore les intervalles finissant à sec : sans cette
 * exception, une cuve vide et un groupe muet sortiraient des sites à livrer.
 */
export function autonomieDe(stock: number, consoJour: number, fond = 0): number | null {
  if (consoJour > 0) return Math.round((Math.max(0, stock - fond) / consoJour) * 10) / 10;
  return stock <= Math.max(SEUIL_VIDE_L, fond) ? 0 : null;
}

/**
 * Site à proposer à la livraison : rupture dans l'horizon, OU cuve sous la
 * réserve minimale. Un site secouru consomme si peu que son autonomie paraît
 * longue jusqu'au bout ; une seule coupure CEET le met alors à sec. Règle unique
 * de la page, de son export, des tournées et de la synthèse.
 */
export const estALivrer = (s: Pick<SiteForecast, 'autonomieJours' | 'niveauCuve'>, horizonJours: number): boolean =>
  s.niveauCuve != null || (s.autonomieJours != null && s.autonomieJours <= horizonJours);

/** Position du stock par rapport au robinet et à la réserve (`reserve` 0 : désactivée). */
export function niveauCuveDe(stock: number, fond: number, reserve: number): SiteForecast['niveauCuve'] {
  if (stock <= fond) return 'SOUS_ROBINET';
  return stock <= reserve ? 'SOUS_RESERVE' : null;
}

/** Pente d'une régression linéaire simple y = a·x + b (moindres carrés). */
function linregSlope(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 2) return 0;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  return den === 0 ? 0 : num / den;
}

/** Distance approx. (km) entre deux points GPS (haversine). */
function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLng = ((bLng - aLng) * Math.PI) / 180;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/**
 * Prévision de réapprovisionnement par site : estime la consommation journalière
 * (historique des relevés, sinon théorique GE), prédit la date de rupture, et
 * recommande une date de livraison + une quantité (remplissage cuve).
 */
// Mémoïsé 60 s : déduplique les scans répétés et les requêtes concurrentes d'un même chargement de page.
// `robinetCm` / `reserveCm` : hauteurs à essayer à la place des paramètres (scripts de comptage).
interface OptsPrevision { region?: string; horizonJours?: number; all?: boolean; robinetCm?: number; reserveCm?: number }
export function forecastSites(opts: OptsPrevision = {}): Promise<SiteForecast[]> {
  const key = `forecast:${opts.region ?? '*'}:${opts.horizonJours ?? '*'}:${opts.all ? 'all' : 'due'}:${opts.robinetCm ?? '*'}:${opts.reserveCm ?? '*'}`;
  return memo(key, 60_000, () => forecastSitesImpl(opts));
}

/**
 * Priorité d'un site selon son autonomie :
 *   CRITIQUE    jusqu'au seuil (délai + sécurité, + marge GE permanent) ;
 *   URGENT      les `margeUrgent` jours qui suivent ;
 *   A_PLANIFIER au-delà.
 * La limite d'URGENT était la moitié de l'horizon des paramètres : avec 14 j et
 * un seuil critique de 6 j, la tranche ne durait qu'un jour, et un GE permanent
 * (seuil 8 j) n'était jamais urgent. Elle part désormais du seuil critique.
 */
export function prioriteAppro(autonomieJours: number, seuilCritique: number, margeUrgent: number): SiteForecast['priorite'] {
  if (autonomieJours <= seuilCritique) return 'CRITIQUE';
  if (autonomieJours <= seuilCritique + Math.max(0, margeUrgent)) return 'URGENT';
  return 'A_PLANIFIER';
}

/**
 * Sites raccordés à la CEET seulement : sur un hybride solaire + GE, le groupe
 * relaie le soleil, pas le secteur - ses heures ne disent rien des coupures.
 */
export const secouruCEET = (s: { powerConfig: string; statutGE: string | null }) =>
  s.statutGE === 'GE_SECOURS' && (s.powerConfig === 'CEET_GE' || s.powerConfig === 'HYBRIDE_CEET_GE');

/** Identifiants des groupes en service du site (à charger avec `isActive: true`). */
export const idsGroupes = (s: { groupes: { id: string }[] }): ReadonlySet<string> => new Set(s.groupes.map((g) => g.id));

type SiteTheorique = Parameters<typeof calculerStockSite>[0] & {
  powerConfig: string; statutGE: string; puissanceGEkva: unknown;
  groupes: { puissanceKva: unknown; statut: string }[];
};

/**
 * Valeurs théoriques d'un site d'après sa configuration GE (partagées avec le
 * script de mesure des prévisions, qui doit rejouer le même calcul).
 */
export function theoriqueSite(site: SiteTheorique, gp: ReturnType<typeof geParams>) {
  // Conso théorique = somme des GE actifs (multi-GE) ; sinon repli sur la puissance agrégée.
  const consoTheoriqueJour = (site.groupes.length
    ? site.groupes.reduce((s, g) => s + litresMoisGE(n(g.puissanceKva), g.statut, gp), 0)
    : calculerStockSite(site, null, gp).litresMois) / 30;
  // Débit L/h théorique (somme des GE) et heures/jour théoriques selon le statut.
  const litresParHeure = site.groupes.length
    ? site.groupes.reduce((s, g) => s + litresParHeureGE(n(g.puissanceKva), g.statut, gp), 0)
    : litresParHeureGE(n(site.puissanceGEkva), site.statutGE, gp);
  const heuresJourTheorique = (site.statutGE === 'GE_PERMANENT' ? gp.heuresMoisPermanent : gp.heuresMoisSecours) / 30;
  // Seuls les GE qui comptent dans le débit (puissance connue) entrent dans la moyenne.
  const nbGroupes = Math.max(1, site.groupes.filter((g) => litresParHeureGE(n(g.puissanceKva), g.statut, gp) > 0).length);
  return { consoTheoriqueJour, litresParHeure, heuresJourTheorique, nbGroupes };
}

async function forecastSitesImpl(opts: OptsPrevision): Promise<SiteForecast[]> {
  const horizon = opts.horizonJours ?? getNum('appro.horizonJours', env.APPRO_HORIZON_JOURS);
  const leadSec = getNum('appro.leadTimeJours', env.APPRO_LEAD_TIME_JOURS) + getNum('appro.securiteJours', env.APPRO_STOCK_SECURITE_JOURS);
  const now = Date.now();
  const fenetre = new Date(now - FENETRE_HISTORIQUE_JOURS * DAY);

  const parc = await prisma.site.findMany({
    where: { isActive: true, ...(opts.region ? { region: opts.region } : {}) },
    select: {
      id: true, code: true, nom: true, region: true, latitude: true, longitude: true,
      cuveVolumeLitres: true, powerConfig: true, statutGE: true, puissanceGEkva: true,
      groupes: { where: { isActive: true }, select: { id: true, puissanceKva: true, statut: true } },
    },
  });
  // Un site passé en « CEET uniquement » garde des mois de relevés et de jauges :
  // son ancienne consommation le laissait dans les sites à livrer.
  const sites = parc.filter((s) => !sansGroupeAAlimenter(s));
  if (!sites.length) return [];
  const ids = sites.map((s) => s.id);

  // Relevés GE de la fenêtre (conso + niveau de cuve + heures de marche), triés par date.
  const releves = await prisma.releveEnergie.findMany({
    where: { siteId: { in: ids }, source: 'GE', dateReleve: { gte: fenetre } },
    select: {
      siteId: true, groupeId: true, dateReleve: true,
      gasoilConsommeLitres: true, volumeGasoilLitres: true,
      heuresFonctGE: true, indexHeuresGE: true,
    },
    orderBy: { dateReleve: 'asc' },
  });
  const parSite = new Map<string, typeof releves>();
  for (const r of releves) {
    const arr = parSite.get(r.siteId) ?? [];
    arr.push(r);
    parSite.set(r.siteId, arr);
  }
  const toLite = (rs: typeof releves): ReleveConsoLite[] => rs.map((r) => ({
    date: r.dateReleve, groupeId: r.groupeId,
    conso: r.gasoilConsommeLitres != null ? n(r.gasoilConsommeLitres) : null,
    heures: r.heuresFonctGE != null ? n(r.heuresFonctGE) : null,
    index: r.indexHeuresGE != null ? n(r.indexHeuresGE) : null,
  }));

  // Médiane régionale des heures de marche/jour des sites SECOURS mesurables :
  // les coupures CEET sont corrélées géographiquement — meilleure hypothèse que
  // les 8 h/j forfaitaires pour un site secours sans historique propre.
  const heuresParRegion = new Map<string, number[]>();
  for (const site of sites) {
    if (!secouruCEET(site)) continue;
    const lite = toLite(parSite.get(site.id) ?? []);
    const hj = heuresJourMesurees(lite, idsGroupes(site));
    if (hj != null) {
      const arr = heuresParRegion.get(site.region) ?? [];
      arr.push(hj);
      heuresParRegion.set(site.region, arr);
    }
  }

  // Dépotages récents, regroupés par site (rehausse le stock après le dernier relevé).
  const depots = await prisma.depotage.findMany({
    where: { siteId: { in: ids }, dateDepotage: { gte: fenetre } },
    select: { siteId: true, dateDepotage: true, volumeLitres: true, stockAvantLitres: true, stockApresLitres: true, ligneLivraisonId: true },
  });
  const depotsBySite = new Map<string, typeof depots>();
  for (const d of depots) {
    const arr = depotsBySite.get(d.siteId) ?? [];
    arr.push(d);
    depotsBySite.set(d.siteId, arr);
  }

  const mouvements = await mouvementsSignesParSite(ids, fenetre);

  // Camions planifiés ou en route (brouillons compris), non encore soldés.
  const lignesOuvertes = await prisma.ligneLivraison.findMany({
    where: {
      siteId: { in: ids },
      statut: { in: ['PREVU', 'PARTIEL'] },
      // Un chargement clôturé est définitivement soldé : son reste ne viendra plus.
      bonLivraison: { statut: { in: ['PLANIFIE', 'CHARGE'] }, dateCloture: null },
    },
    select: {
      id: true, siteId: true, volumePrevuLitres: true, volumeLivreLitres: true,
      bonLivraison: { select: { numeroBL: true, dateChargement: true, createdAt: true, isBrouillon: true } },
    },
  });
  const prevues = livraisonsPrevuesParSite(
    lignesOuvertes.map((l) => ({
      ligneId: l.id, siteId: l.siteId, prevu: n(l.volumePrevuLitres), livre: n(l.volumeLivreLitres),
      numeroBL: l.bonLivraison.numeroBL, dateChargement: l.bonLivraison.dateChargement,
      creeLe: l.bonLivraison.createdAt, brouillon: l.bonLivraison.isBrouillon,
    })),
    new Map([...depotsBySite].map(([k, v]) => [k, v.map((d) => ({ date: d.dateDepotage, ligneLivraisonId: d.ligneLivraisonId }))])),
    new Date(now),
  );

  // Litres sous le robinet et sous la réserve, cuve par cuve. Tout le parc, même
  // pour une région : une cuve sans barème s'estime d'après les autres.
  const cuves = await memo('cuves:parc', 60_000, chargerCuves);
  const robinetCm = opts.robinetCm ?? getNum('carburant.hauteurRobinetCm', 7);
  const reserveCm = opts.reserveCm ?? getNum('appro.hauteurReserveCm', 10);
  const fonds = litresSousHauteur(cuves, robinetCm);
  const reserves = litresSousHauteur(cuves, reserveCm);

  const gp = geParams();
  const out: SiteForecast[] = [];
  for (const site of sites) {
    const hist = parSite.get(site.id) ?? [];
    // Niveau de cuve = DERNIER relevé PORTANT un volume. La cuve est partagée au
    // niveau site ; sur un site multi-GE, la clôture crée plusieurs relevés au
    // même timestamp dont un seul porte le volume — prendre le tout dernier
    // (souvent volume null) donnait un faux stock 0 L.
    let dernier: (typeof hist)[number] | null = null;
    for (let i = hist.length - 1; i >= 0; i--) {
      if (hist[i].volumeGasoilLitres != null) { dernier = hist[i]; break; }
    }

    // Dernier stock CONNU = dernière MESURE (relevé ou jauge après un dépotage
    // crédible) + dépotages POSTÉRIEURS : même règle que la page « Stock
    // carburant » (stockDepuisMesure). Sans mesure, on part des dépotages de
    // la fenêtre (meilleure estimation que 0).
    const depotsSite = (depotsBySite.get(site.id) ?? []).map(depotageLite);
    const releveCuve = dernier ? { date: dernier.dateReleve, litres: n(dernier.volumeGasoilLitres) } : null;
    const etat = stockDepuisMesure(releveCuve, depotsSite);

    const { consoTheoriqueJour, litresParHeure, heuresJourTheorique, nbGroupes } = theoriqueSite(site, gp);

    const capacite = site.cuveVolumeLitres != null ? n(site.cuveVolumeLitres) : null;
    const entreesSorties = [...depotsSite, ...(mouvements.get(site.id) ?? [])];

    // Bilan de cuve d'abord ; à défaut de jauges, débit réel × heures mesurées
    // puis replis successifs (EWMA litres → médiane régionale → théorique kVA).
    const est = estimerConsoJour({
      releves: toLite(hist),
      litresParHeureTheorique: litresParHeure,
      heuresJourTheorique,
      nbGroupes,
      groupesActifs: idsGroupes(site),
      bilanCuveJour: consoBilanCuve(
        visitesCuve(hist.map((r) => ({ date: r.dateReleve, litres: r.volumeGasoilLitres != null ? n(r.volumeGasoilLitres) : null })), capacite),
        entreesSorties, new Date(now),
      ),
      heuresJourRegion: secouruCEET(site) ? mediane(heuresParRegion.get(site.region) ?? []) : null,
    });
    const consoJour = consoRetenue(est, consoTheoriqueJour);
    const { source, tendance } = est;

    if (consoJour <= 0 && consoTheoriqueJour <= 0) continue; // pas de GE / pas de conso → pas concerné
    // Aucune donnée de niveau (jamais de relevé de cuve ni de dépotage) → stock inconnu,
    // on ne peut pas prévoir. Un relevé mesurant 0 L, lui, reste classé (cuve vide réelle).
    if (!etat) continue;

    // Stock ESTIMÉ aujourd'hui : le dernier stock connu, moins la conso écoulée
    // depuis la mesure. L'autonomie et la date de rupture en découlent.
    const depuisRef = entreesSorties.filter((e) => e.date > etat.reference);
    const stockMesure = etat.litres + (mouvements.get(site.id) ?? [])
      .filter((m) => m.date > etat.reference).reduce((s, m) => s + m.litres, 0);
    // Niveau AU JOUR de la référence (etat.litres compte déjà les livraisons suivantes).
    const litresReference = etat.litres - depotsSite.filter((d) => d.date > etat.reference).reduce((s, d) => s + d.litres, 0);
    // Cuve qu'on ne peut ni calculer ni estimer : pas de fond inventé.
    const fond = fonds.get(site.id)?.litres ?? 0;
    const { litres: stockActuel, videDepuis } = estimerStockAu(
      { date: etat.reference, litres: litresReference }, depuisRef, consoJour, new Date(now), fond,
    );
    const niveauCuve = niveauCuveDe(stockActuel, fond, reserves.get(site.id)?.litres ?? 0);

    const autonomieJours = autonomieDe(stockActuel, consoJour, fond);
    // Cuve déjà vide selon l'estimation : la rupture est PASSÉE, à sa date.
    const dateRupture = videDepuis ? videDepuis.getTime() : autonomieJours != null ? now + autonomieJours * DAY : null;
    const dateLivraison = dateRupture != null ? dateRupture - leadSec * DAY : null;

    // Temps de marche du GE (h/jour) : mesuré si disponible, sinon dérivé du débit.
    const heuresGEJour = est.heuresJour != null
      ? Math.round(est.heuresJour * 10) / 10
      : litresParHeure > 0 ? Math.round((consoJour / litresParHeure) * 10) / 10 : null;
    const joursAvantLivraison = dateLivraison != null ? Math.round(((dateLivraison - now) / DAY) * 10) / 10 : null;

    // On ne retient que les sites dus dans l'horizon (sauf scan complet pour anomalies).
    if (!opts.all && !estALivrer({ autonomieJours, niveauCuve }, horizon)) continue;

    const joursJusquaLivraison = Math.max(0, joursAvantLivraison ?? 0);
    // Le fond reste dans la cuve : l'oublier ferait commander plus qu'elle ne peut recevoir.
    const stockALivraison = Math.max(Math.min(stockActuel, fond), stockActuel - consoJour * joursJusquaLivraison);
    const cible = capacite ?? consoJour * (horizon + leadSec); // remplir la cuve, ou viser l'horizon
    // Le gasoil déjà en route ou planifié est déduit : sans cela le site
    // revenait dans les tournées tant que le camion n'avait pas dépoté.
    const prevue = prevues.get(site.id) ?? null;
    const quantiteRecommandee = Math.max(0, Math.round(cible - stockALivraison - (prevue?.litres ?? 0)));
    const livraisonPrevue: LivraisonPrevue | null = prevue
      ? { ...prevue, apresRupture: prevue.date != null && dateRupture != null && new Date(prevue.date).getTime() > dateRupture }
      : null;

    // Seuil DURCI pour un site 100 % gasoil : sans secteur pour encaisser un
    // retard de livraison, sa marge d'erreur est nulle — il passe Critique
    // avec quelques jours d'avance (réglable, 0 = désactivé).
    const rang = rangEnergie(site.powerConfig, site.statutGE);
    const margeGasoil = rang === 0 ? getNum('appro.margeGePermanentJours', 2) : 0;
    const priorite = prioriteAppro(autonomieJours ?? Infinity, leadSec + margeGasoil, getNum('appro.margeUrgentJours', 5));

    out.push({
      siteId: site.id, code: site.code, nom: site.nom, region: site.region,
      latitude: site.latitude != null ? n(site.latitude) : null,
      longitude: site.longitude != null ? n(site.longitude) : null,
      capaciteCuve: capacite,
      stockActuel: Math.round(stockActuel),
      stockMesure: Math.round(stockMesure),
      fondCuve: Math.round(fond),
      niveauCuve,
      consoJour: Math.round(consoJour * 10) / 10,
      consoTheoriqueJour: Math.round(consoTheoriqueJour * 10) / 10,
      tendance,
      source,
      derniereMesure: etat?.mesure ? etat.reference.toISOString() : null,
      heuresGEJour,
      autonomieJours,
      dateRupture: dateRupture != null ? new Date(dateRupture).toISOString() : null,
      dateLivraisonCible: dateLivraison != null ? new Date(dateLivraison).toISOString() : null,
      joursAvantLivraison,
      quantiteRecommandee,
      priorite,
      rangEnergie: rang,
      livraisonPrevue,
    });
  }

  // Plus urgent d'abord ; à urgence comparable (même jour de livraison
  // requis), la dépendance au gasoil départage : un site sans secours passe
  // devant un site secouru par la CEET.
  return out.sort((a, b) => {
    // Sans date de livraison (groupe à l'arrêt) : en fin de liste.
    const ja = Math.ceil(a.joursAvantLivraison ?? Number.MAX_SAFE_INTEGER);
    const jb = Math.ceil(b.joursAvantLivraison ?? Number.MAX_SAFE_INTEGER);
    if (ja !== jb) return ja - jb;
    if (a.rangEnergie !== b.rangEnergie) return a.rangEnergie - b.rangEnergie;
    return (a.autonomieJours ?? 0) - (b.autonomieJours ?? 0);
  });
}

/** En dessous, une capacité est une erreur de saisie (« 19 » pour 19 000), pas une citerne. */
const CITERNE_MIN_L = 1000;
/** Un arrêt de plus ne se justifie pas pour moins que cela. */
const COMPLEMENT_MIN_L = 500;

export interface Flotte {
  /** Une capacité par camion utilisable, de la plus grande à la plus petite. */
  capacites: number[];
  /** PARAMETRE : aucun camion actif n'a de capacité, on prend celle des paramètres. */
  source: 'FLOTTE' | 'PARAMETRE';
  /** Camions actifs laissés de côté, faute de capacité exploitable. */
  nbSansCapacite: number;
}

/** Citernes ACTIVES de la flotte transport : un camion ajouté, retiré ou corrigé change les tournées. */
export async function flotteCiternes(): Promise<Flotte> {
  const camions = await prisma.vehicule.findMany({ where: { isActive: true }, select: { capaciteCiterneLitres: true } });
  const capacites = camions.map((c) => n(c.capaciteCiterneLitres)).filter((c) => c >= CITERNE_MIN_L).sort((a, b) => b - a);
  const nbSansCapacite = camions.length - capacites.length;
  return capacites.length
    ? { capacites, source: 'FLOTTE', nbSansCapacite }
    : { capacites: [getNum('appro.camionCapaciteLitres', env.CAMION_CAPACITE_LITRES)], source: 'PARAMETRE', nbSansCapacite };
}

/**
 * Sites qui peuvent COMPLÉTER un camion : pas encore à livrer, mais dont le tour
 * vient dans les `jours` qui suivent l'horizon. Un site déjà sur un bon est exclu.
 */
export function candidatsComplement(sites: SiteForecast[], horizonJours: number, jours: number): SiteForecast[] {
  if (!(jours > 0)) return [];
  return sites.filter((s) => !estALivrer(s, horizonJours) && estALivrer(s, horizonJours + jours)
    && !s.livraisonPrevue && s.latitude != null && s.longitude != null && (s.capaciteCuve ?? 0) > 0);
}

/** Tournées de la page et de la synthèse : flotte réelle, camions complétés. `sites` : le parc entier. */
export async function tourneesFlotte(sites: SiteForecast[], horizonJours: number): Promise<{ tournees: Tournee[]; flotte: Flotte }> {
  const flotte = await flotteCiternes();
  const tournees = suggestTournees(sites.filter((s) => estALivrer(s, horizonJours)), flotte.capacites, pasTournee(), {
    candidats: candidatsComplement(sites, horizonJours, getNum('appro.complementJours', 14)),
    detourMaxKm: getNum('appro.complementDetourKm', 15),
  });
  return { tournees, flotte };
}

/**
 * Optimisation des tournées (Phase 2) : par région, on minimise le NOMBRE de
 * camions (regroupement capacitaire par balayage angulaire « sweep ») et les
 * KILOMÈTRES (ordre intra-tournée par plus-proche-voisin puis amélioration 2-opt).
 *
 * `capacites` : une valeur par camion. Chacun part à son tour, sinon la plus
 * grande citerne ferait toutes les tournées pendant que les autres attendent.
 * `complement` : sites proches ajoutés dans la place restante.
 * `sitesMax` : arrêts par voyage, compléments compris.
 */
export function suggestTournees(
  forecasts: SiteForecast[],
  capacites: number | number[] = getNum('appro.camionCapaciteLitres', env.CAMION_CAPACITE_LITRES),
  pas = pasTournee(),
  complement?: { candidats: SiteForecast[]; detourMaxKm: number },
  sitesMax = sitesMaxTournee(),
): Tournee[] {
  const parc = (Array.isArray(capacites) ? [...capacites] : [capacites]).sort((a, b) => b - a);
  // Découpe d'abord les besoins en demandes ≤ la plus grande citerne (gros site =
  // plusieurs passages), PUIS regroupe — le surplus n'est plus jamais perdu.
  const dus = explodeDemandes(forecasts, parc[0], pas);
  const parRegion = new Map<string, Demande[]>();
  for (const f of dus) {
    const arr = parRegion.get(f.region) ?? [];
    arr.push(f);
    parRegion.set(f.region, arr);
  }

  // Prochain camion du tour de rôle capable de porter la demande.
  let enAttente: number[] = [];
  const prochaineCiterne = (litres: number): number => {
    let i = enAttente.findIndex((c) => c >= litres);
    if (i < 0) { i = enAttente.length; enAttente = [...enAttente, ...parc]; } // parc[0] porte toute demande
    return enAttente.splice(i, 1)[0];
  };
  /** Rend la citerne `c` au tour de rôle contre la plus petite en attente qui suffit. */
  const plusPetite = (c: number, litres: number): number => {
    const choix = Math.min(...enAttente.filter((x) => x >= litres && x < c));
    if (!Number.isFinite(choix)) return c;
    enAttente[enAttente.indexOf(choix)] = c;
    return choix;
  };

  const chargements: Chargement[] = [];
  for (const list of parRegion.values()) {
    const geo = list.filter((f) => f.latitude != null && f.longitude != null);
    const sansGeo = list.filter((f) => f.latitude == null || f.longitude == null);

    // 1) Regroupement capacitaire par balayage angulaire autour du barycentre.
    const loads = sweepCapacitated(geo, prochaineCiterne, sitesMax);
    // 2) Sites sans coordonnées : placés au mieux (premier camion ayant de la place).
    for (const f of sansGeo) {
      const slot = loads.find((l) => l.sites.length < sitesMax && volumeCharge(l.sites) + f._part <= l.capacite);
      if (slot) slot.sites.push(f); else loads.push({ capacite: prochaineCiterne(f._part), sites: [f] });
    }
    // 3) Le dernier chargement d'une région est un reliquat : inutile d'y
    // envoyer un 19 000 L si un plus petit camion attend son tour.
    const dernier = loads[loads.length - 1];
    dernier.capacite = plusPetite(dernier.capacite, volumeCharge(dernier.sites));
    chargements.push(...loads);
  }

  // 4) Les plus urgentes d'abord : elles partent en premier, et choisissent en
  // premier leurs compléments.
  const urgence = (c: Chargement) => Math.min(...c.sites.map((s) => s.joursAvantLivraison ?? Number.MAX_SAFE_INTEGER));
  chargements.sort((a, b) => urgence(a) - urgence(b) || volumeCharge(b.sites) - volumeCharge(a.sites));

  // 5) Pour chaque camion : ordre optimisé, compléments, distance.
  const disponibles = new Set(complement?.candidats ?? []);
  return chargements.map(({ capacite, sites }) => {
    let ordered = twoOpt(nearestNeighbour(sites));
    if (complement) ordered = completer(ordered, capacite, disponibles, complement.detourMaxKm, pas, sitesMax);
    const total = volumeCharge(ordered);
    const dates = sites.flatMap((f) => (f.dateLivraisonCible ? [f.dateLivraisonCible] : [])).sort();
    return {
      region: sites[0].region,
      sites: ordered.map((f) => ({
        siteId: f.siteId, code: f.code, nom: f.nom, quantite: f._part,
        ...(f._nbPassages > 1 ? { passage: f._passage, nbPassages: f._nbPassages } : {}),
        ...(f._complement ? { complement: f._complement } : {}),
      })),
      total,
      complement: volumeCharge(ordered.filter((f) => f._complement)),
      capacite,
      nbCritiques: new Set(sites.filter((f) => f.priorite === 'CRITIQUE').map((f) => f.siteId)).size,
      livrerAvant: dates[0] ?? null,
      distanceKm: Math.round(pathDistance(ordered) * 10) / 10,
      tauxRemplissage: Math.round((total / capacite) * 100),
    };
  });
}

const volumeCharge = (sites: Demande[]): number => sites.reduce((s, f) => s + f._part, 0);

/**
 * Remplit la place restante avec des sites de la même région, sur la route ou
 * tout près (`detourMaxKm`, à vol d'oiseau), le plus tôt à sec d'abord. Les
 * retenus sont retirés de `disponibles` : un site ne complète qu'un camion.
 *
 * Quantité = place dans la cuve AUJOURD'HUI. `quantiteRecommandee` vaut pour la
 * date de livraison cible, plusieurs semaines plus tard : elle ferait déborder.
 */
function completer(route: Demande[], capacite: number, disponibles: Set<SiteForecast>, detourMaxKm: number, pas: number, sitesMax: number): Demande[] {
  const out = [...route];
  while (out.length < sitesMax) {
    const libre = capacite - volumeCharge(out);
    let choix: { site: SiteForecast; part: number; detour: number; position: number } | null = null;
    for (const c of disponibles) {
      if (c.region !== route[0].region || c.autonomieJours == null) continue;
      const part = auPas(Math.floor(Math.min(libre, (c.capaciteCuve ?? 0) - c.stockActuel)), pas);
      if (part < Math.max(pas, COMPLEMENT_MIN_L)) continue;
      const ins = insertion(out, c);
      if (!ins || ins.detour > detourMaxKm) continue;
      const ecart = choix ? c.autonomieJours - choix.site.autonomieJours! : -1;
      if (ecart < 0 || (ecart === 0 && ins.detour < choix!.detour)) choix = { site: c, part, ...ins };
    }
    if (!choix) return out;
    disponibles.delete(choix.site);
    out.splice(choix.position, 0, {
      ...choix.site, _part: choix.part, _passage: 1, _nbPassages: 1,
      _complement: { detourKm: Math.round(choix.detour * 10) / 10, autonomieJours: choix.site.autonomieJours! },
    });
  }
  return out;
}

/** Meilleure place d'un site dans une route ouverte, et kilomètres ajoutés. Null : aucun point GPS sur la route. */
function insertion(route: SiteForecast[], site: SiteForecast): { position: number; detour: number } | null {
  // twoOpt et nearestNeighbour rangent les sites sans GPS en fin de route.
  const pts = route.filter((f) => f.latitude != null && f.longitude != null);
  if (!pts.length) return null;
  const d = (a: SiteForecast, b: SiteForecast) => distanceKm(a.latitude!, a.longitude!, b.latitude!, b.longitude!);
  let meilleur = { position: 0, detour: d(site, pts[0]) };
  for (let i = 1; i <= pts.length; i++) {
    const detour = i === pts.length ? d(pts[i - 1], site) : d(pts[i - 1], site) + d(site, pts[i]) - d(pts[i - 1], pts[i]);
    if (detour < meilleur.detour) meilleur = { position: i, detour };
  }
  return meilleur;
}

/** Découpe des sites (avec GPS) en camions par balayage angulaire (sweep CVRP) ; `citerne` donne la capacité du suivant. */
function sweepCapacitated(sites: Demande[], citerne: (litres: number) => number, sitesMax: number): Chargement[] {
  if (!sites.length) return [];
  const cLat = sites.reduce((s, f) => s + (f.latitude as number), 0) / sites.length;
  const cLng = sites.reduce((s, f) => s + (f.longitude as number), 0) / sites.length;
  const byAngle = [...sites].sort(
    (a, b) => Math.atan2((a.latitude as number) - cLat, (a.longitude as number) - cLng)
      - Math.atan2((b.latitude as number) - cLat, (b.longitude as number) - cLng)
  );
  const loads: Chargement[] = [];
  let cur: Chargement | null = null;
  for (const f of byAngle) {
    if (!cur || cur.sites.length >= sitesMax || volumeCharge(cur.sites) + f._part > cur.capacite) {
      cur = { capacite: citerne(f._part), sites: [] };
      loads.push(cur);
    }
    cur.sites.push(f);
  }
  return loads;
}

/** Ordonne un camion par plus-proche-voisin (route ouverte). */
function nearestNeighbour<S extends SiteForecast>(load: S[]): S[] {
  const geo = load.filter((f) => f.latitude != null && f.longitude != null);
  const sansGeo = load.filter((f) => f.latitude == null || f.longitude == null);
  if (geo.length <= 2) return [...geo, ...sansGeo];
  const remaining = [...geo];
  const route: S[] = [remaining.shift()!];
  while (remaining.length) {
    const last = route[route.length - 1];
    let bestIdx = 0, bestDist = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const d = distanceKm(last.latitude!, last.longitude!, remaining[i].latitude!, remaining[i].longitude!);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    route.push(remaining.splice(bestIdx, 1)[0]);
  }
  return [...route, ...sansGeo];
}

/** Amélioration 2-opt d'une route ouverte (réduit les croisements). */
function twoOpt<S extends SiteForecast>(route: S[]): S[] {
  const pts = route.filter((f) => f.latitude != null && f.longitude != null);
  const rest = route.filter((f) => f.latitude == null || f.longitude == null);
  if (pts.length < 4) return route;
  let best = [...pts];
  let improved = true;
  let guard = 0;
  while (improved && guard++ < 50) {
    improved = false;
    for (let i = 0; i < best.length - 1; i++) {
      for (let k = i + 1; k < best.length; k++) {
        const candidate = best.slice(0, i).concat(best.slice(i, k + 1).reverse(), best.slice(k + 1));
        if (pathDistance(candidate) + 1e-6 < pathDistance(best)) { best = candidate; improved = true; }
      }
    }
  }
  return [...best, ...rest];
}

/** Longueur d'une route ouverte (somme des segments consécutifs, en km). */
function pathDistance(route: SiteForecast[]): number {
  let d = 0;
  for (let i = 0; i < route.length - 1; i++) {
    const a = route[i], b = route[i + 1];
    if (a.latitude == null || a.longitude == null || b.latitude == null || b.longitude == null) continue;
    d += distanceKm(a.latitude, a.longitude, b.latitude, b.longitude);
  }
  return d;
}
