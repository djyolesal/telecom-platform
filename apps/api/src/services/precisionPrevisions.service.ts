import { consoBilanCuve, entreesEntre, FENETRE_HISTORIQUE_JOURS, SEUIL_VIDE_L, TOLERANCE_REMONTEE_L, visiteAmbigue } from './bilanCuve.service';
import { consoRetenue, estimerConsoJour, ReleveConsoLite, SiteForecast } from './replenishment.service';
import { PointStock } from './stockCourant.service';

/**
 * JUSTESSE des prévisions du réapprovisionnement, rejouées sur le passé
 * (fonctions pures ; le chargement est dans scripts/mesurerPrecisionPrevisions).
 *
 * Pour chaque visite mesurant la cuve (T1), on se replace à la visite
 * précédente (T0) avec SEULEMENT ce qu'on savait alors : même estimation de la
 * consommation que la plateforme (estimerConsoJour, 120 jours de relevés), puis
 * on prévoit le niveau à T1 en rejouant les livraisons et mouvements réels de
 * l'intervalle. L'écart au niveau mesuré à T1 dit de combien la prévision se
 * trompe ; divisé par la consommation HABITUELLE du site (moyenne de ses
 * intervalles mesurables), il donne l'erreur en JOURS sur la date de rupture -
 * la grandeur qui compte pour planifier un camion. Diviser par la conso de
 * l'intervalle jugé, et n'en garder que les plus gourmands, faussait le résumé :
 * on ne retenait que les périodes où la prévision ne pouvait qu'être dépassée.
 *
 * Le stock prévu n'est PAS ramené à zéro : un niveau négatif dit « la cuve
 * devait être vide depuis ». Le brider à 0 effacerait une partie de l'erreur.
 *
 * Un écart POSITIF est optimiste (on croyait la cuve plus pleine) : c'est le
 * sens dangereux, celui qui laisse un site tomber à sec.
 */

const DAY = 86_400_000;
export const ECART_MAX_JOURS = 45;    // au-delà, deux visites ne forment plus un intervalle utile
/** Sous cette conso habituelle, une erreur en jours n'a pas de sens (site qui ne consomme presque rien). */
export const CONSO_MIN_JOURS = 5;

export const METHODES_PREV = ['PLATEFORME', 'ANCIEN_CALCUL', 'DERNIER_INTERVALLE', 'THEORIQUE'] as const;
export type MethodePrev = (typeof METHODES_PREV)[number];

export type Categorie = 'MESURABLE' | 'VIDE_A_LA_MESURE' | 'LIVRAISON_AMBIGUE' | 'REMONTEE_SANS_LIVRAISON';

export interface PrevisionMethode {
  consoJour: number | null;
  stockPrevu: number | null;
  ecartL: number | null;     // prévu − mesuré
  ecartJours: number | null; // ecartL ÷ conso habituelle du site/j
}

export interface EssaiPrevision {
  du: Date;
  au: Date;
  jours: number;
  depart: number;
  entrees: number;           // livraisons + mouvements de l'intervalle (signés)
  mesure: number;
  consoReelleJour: number;
  /** Conso moyenne du site sur ses intervalles mesurables de la période (null si aucun). */
  consoSiteJour: number | null;
  source: SiteForecast['source'];
  categorie: Categorie;
  prevu: Record<MethodePrev, PrevisionMethode>;
}

export interface DonneesSite {
  /** Niveaux de cuve mesurés aux visites, un par jour, triés. */
  visites: PointStock[];
  /** Relevés GE (conso, heures, index), triés. */
  releves: ReleveConsoLite[];
  /** Dépotages et mouvements signés. */
  evenements: PointStock[];
  theorique: { consoTheoriqueJour: number; litresParHeure: number; heuresJourTheorique: number; nbGroupes?: number };
  /** Groupes aujourd'hui en service sur le site. */
  groupesActifs?: ReadonlySet<string>;
  /** Médiane régionale des heures de marche à une date (null si le site n'est pas secouru CEET). */
  heuresRegionAu: (d: Date) => number | null;
}

function prevoir(depart: number, entrees: number, jours: number, consoJour: number | null, mesure: number): PrevisionMethode {
  if (consoJour == null) return { consoJour: null, stockPrevu: null, ecartL: null, ecartJours: null };
  const stockPrevu = depart + entrees - consoJour * jours;
  return { consoJour, stockPrevu, ecartL: stockPrevu - mesure, ecartJours: null }; // jours : posés une fois la conso du site connue
}

/** Rejoue la prévision à chaque visite de la période [depuis, jusqua). */
export function essaisPrevisionSite(d: DonneesSite, depuis: Date, jusqua: Date): EssaiPrevision[] {
  const out: EssaiPrevision[] = [];
  for (let i = 1; i < d.visites.length; i++) {
    const t1 = d.visites[i];
    if (t1.date < depuis || t1.date >= jusqua) continue;
    const t0 = d.visites[i - 1];
    const jours = (t1.date.getTime() - t0.date.getTime()) / DAY;
    if (jours < 1 || jours > ECART_MAX_JOURS) continue;

    const entrees = entreesEntre(d.evenements, t0.date, t1.date);
    const consoReelleJour = (t0.litres + entrees - t1.litres) / jours;
    const ambigu = visiteAmbigue(d.evenements, t0) || visiteAmbigue(d.evenements, t1);
    const categorie: Categorie = ambigu ? 'LIVRAISON_AMBIGUE'
      : t1.litres <= SEUIL_VIDE_L ? 'VIDE_A_LA_MESURE'
      : consoReelleJour * jours < -TOLERANCE_REMONTEE_L ? 'REMONTEE_SANS_LIVRAISON' : 'MESURABLE';

    // Ce que la plateforme aurait estimé à T0, avec les seuls relevés connus alors.
    const debut = t0.date.getTime() - FENETRE_HISTORIQUE_JOURS * DAY;
    const connus = d.releves.filter((r) => r.date.getTime() >= debut && r.date <= t0.date);
    const donnees = {
      releves: connus,
      litresParHeureTheorique: d.theorique.litresParHeure,
      heuresJourTheorique: d.theorique.heuresJourTheorique,
      heuresJourRegion: d.heuresRegionAu(t0.date),
      nbGroupes: d.theorique.nbGroupes,
      groupesActifs: d.groupesActifs,
    };
    const theo = d.theorique.consoTheoriqueJour;
    const est = estimerConsoJour({ ...donnees, bilanCuveJour: consoBilanCuve(d.visites, d.evenements, t0.date) });
    const consoPlateforme = consoRetenue(est, theo);
    // Calcul d'avant le 23/12/2026 (débit × heures d'abord), gardé comme repère.
    const consoAncienne = consoRetenue(estimerConsoJour(donnees), theo);

    // Repère naïf : la conso réelle de l'intervalle précédent, telle quelle.
    let consoDernier: number | null = null;
    if (i >= 2) {
      const tm = d.visites[i - 2];
      const j = (t0.date.getTime() - tm.date.getTime()) / DAY;
      if (j >= 1 && j <= ECART_MAX_JOURS) {
        const c = (tm.litres + entreesEntre(d.evenements, tm.date, t0.date) - t0.litres) / j;
        if (c > 0) consoDernier = c;
      }
    }

    const positive = (c: number) => (c > 0 ? c : null);
    const essai = (c: number | null) => prevoir(t0.litres, entrees, jours, c, t1.litres);
    out.push({
      du: t0.date, au: t1.date, jours, depart: t0.litres, entrees, mesure: t1.litres,
      consoReelleJour, consoSiteJour: null, source: est.source, categorie,
      prevu: {
        PLATEFORME: essai(est.source === 'bilan' ? consoPlateforme : positive(consoPlateforme)),
        ANCIEN_CALCUL: essai(positive(consoAncienne)),
        DERNIER_INTERVALLE: essai(consoDernier),
        THEORIQUE: essai(positive(theo)),
      },
    });
  }

  // Erreur en jours : rapportée à la conso habituelle du SITE, la même pour tous
  // ses intervalles - aucun n'est retenu ou écarté selon ce qu'il a consommé.
  const mesurables = out.filter((e) => e.categorie === 'MESURABLE');
  const totalJours = mesurables.reduce((s, e) => s + e.jours, 0);
  if (totalJours > 0) {
    const conso = Math.max(0, mesurables.reduce((s, e) => s + e.consoReelleJour * e.jours, 0) / totalJours);
    for (const e of out) {
      e.consoSiteJour = conso;
      if (conso < CONSO_MIN_JOURS) continue;
      for (const m of METHODES_PREV) {
        const p = e.prevu[m];
        if (p.ecartL != null) p.ecartJours = p.ecartL / conso;
      }
    }
  }
  return out;
}

/**
 * Cuves trouvées vides : la plateforme l'avait-elle vu venir ? La vraie conso y
 * est inconnue (la cuve s'est vidée avant la visite), donc pas d'erreur en
 * jours, mais ce sont les cas les plus graves : ils se comptent à part.
 */
export function cuvesVides<T extends EssaiPrevision>(essais: T[], methode: MethodePrev = 'PLATEFORME') {
  const vides = essais.filter((e) => e.categorie === 'VIDE_A_LA_MESURE' && e.depart > SEUIL_VIDE_L && e.prevu[methode].stockPrevu != null);
  const manquees = vides.filter((e) => e.prevu[methode].stockPrevu! > SEUIL_VIDE_L);
  return { total: vides.length, vues: vides.length - manquees.length, manquees };
}

/**
 * Contrepartie des cuves vides annoncées : cuves annoncées vides et trouvées
 * avec du gasoil. Une méthode qui voit tout vide n'a aucun mérite à ne rien manquer.
 */
export function faussesAlertes(essais: EssaiPrevision[], methode: MethodePrev): { n: number; sur: number } {
  const p = essais.filter((e) => e.categorie === 'MESURABLE' && e.prevu[methode].stockPrevu != null);
  return { n: p.filter((e) => e.prevu[methode].stockPrevu! <= SEUIL_VIDE_L).length, sur: p.length };
}

export interface EffetReserve {
  /** Intervalles jugeables : cuve non vide au départ, aucune livraison entre-temps. */
  sur: number;
  vides: number;           // dont cuves trouvées vides à la visite suivante
  videsDejaProposees: number; // que l'autonomie seule faisait déjà proposer
  ajouts: number;          // intervalles que SEULE la réserve aurait signalés
  ajoutsVides: number;     // dont cuves effectivement trouvées vides
}

/**
 * Une RÉSERVE MINIMALE (proposer tout site passé sous `seuil` litres, quelle que
 * soit son autonomie) aurait-elle aidé ? Rejouée sur le passé : chaque règle est
 * évaluée au plus tard à la visite suivante, sur le stock ESTIMÉ par la
 * plateforme, avec les seules données connues au départ. Un intervalle avec
 * livraison ne dit rien (le site a été servi), il est écarté.
 */
export function rejouerReserve(essais: EssaiPrevision[], seuil: number, horizonJours: number): EffetReserve {
  const r: EffetReserve = { sur: 0, vides: 0, videsDejaProposees: 0, ajouts: 0, ajoutsVides: 0 };
  for (const e of essais) {
    const conso = e.prevu.PLATEFORME.consoJour;
    if (conso == null || e.depart <= SEUIL_VIDE_L || Math.abs(e.entrees) >= 1) continue;
    if (e.categorie !== 'MESURABLE' && e.categorie !== 'VIDE_A_LA_MESURE') continue;
    const vide = e.categorie === 'VIDE_A_LA_MESURE';
    const estime = Math.max(0, e.depart - conso * e.jours);
    const dejaPropose = conso > 0 && estime / conso <= horizonJours;
    r.sur += 1;
    if (vide) r.vides += 1;
    if (dejaPropose) { if (vide) r.videsDejaProposees += 1; continue; }
    if (estime > seuil) continue;
    r.ajouts += 1;
    if (vide) r.ajoutsVides += 1;
  }
  return r;
}

export interface ResumePrevision {
  n: number;
  medianeL: number;
  moyenneL: number;
  biaisL: number;           // moyenne signée : > 0 = optimiste
  a100L: number;            // % d'essais à 100 L près
  nJours: number;           // essais où l'erreur en jours a un sens
  medianeJours: number;
  a2Jours: number;          // % d'essais à 2 jours près
  optimiste2Jours: number;  // % annonçant au moins 2 jours de trop (danger)
  pessimiste2Jours: number; // % annonçant au moins 2 jours de moins (livraison trop tôt)
}

const pct = (k: number, n: number) => (n ? Math.round((k / n) * 100) : 0);
const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0;
};

/** Résumé d'une méthode sur des essais MESURABLES où elle a pu prévoir. */
export function resumerPrevisions(essais: EssaiPrevision[], m: MethodePrev): ResumePrevision | null {
  const p = essais.map((e) => e.prevu[m]).filter((x) => x.ecartL != null);
  if (!p.length) return null;
  const l = p.map((x) => x.ecartL!);
  const j = p.map((x) => x.ecartJours).filter((x): x is number => x != null);
  return {
    n: p.length,
    medianeL: Math.round(median(l.map(Math.abs))),
    moyenneL: Math.round(l.reduce((s, x) => s + Math.abs(x), 0) / l.length),
    biaisL: Math.round(l.reduce((s, x) => s + x, 0) / l.length),
    a100L: pct(l.filter((x) => Math.abs(x) <= 100).length, l.length),
    nJours: j.length,
    medianeJours: Math.round(median(j.map(Math.abs)) * 10) / 10,
    a2Jours: pct(j.filter((x) => Math.abs(x) <= 2).length, j.length),
    optimiste2Jours: pct(j.filter((x) => x >= 2).length, j.length),
    pessimiste2Jours: pct(j.filter((x) => x <= -2).length, j.length),
  };
}
