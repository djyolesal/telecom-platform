import { estimerConsoJour, ReleveConsoLite, SiteForecast } from './replenishment.service';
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
const FENETRE_HISTORIQUE_JOURS = 120; // même fenêtre que forecastSites
export const ECART_MAX_JOURS = 45;    // au-delà, deux visites ne forment plus un intervalle utile
/** Seuil sous lequel une cuve est tenue pour vide à la mesure : la vraie conso est alors inconnue. */
const SEUIL_VIDE_L = 50;
/** Remontée inexpliquée tolérée (bruit de jauge) avant de soupçonner une livraison non enregistrée. */
const TOLERANCE_REMONTEE_L = 100;
/** Livraison trop près d'une visite : on ne sait pas de quel côté de la jauge elle tombe (heure de saisie). */
const AMBIGU_MS = DAY;
const LIVRAISON_MIN_L = 100;
/** Sous cette conso habituelle, une erreur en jours n'a pas de sens (site qui ne consomme presque rien). */
export const CONSO_MIN_JOURS = 5;
/** Bilan de cuve : nombre d'intervalles retenus, les plus récents. */
const BILAN_NB_INTERVALLES = 3;

export const METHODES_PREV = ['PLATEFORME', 'BILAN_CUVE', 'DERNIER_INTERVALLE', 'THEORIQUE'] as const;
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

const entreesEntre = (ev: PointStock[], a: Date, b: Date) =>
  ev.filter((e) => e.date > a && e.date <= b).reduce((s, e) => s + e.litres, 0);

function prevoir(depart: number, entrees: number, jours: number, consoJour: number | null, mesure: number): PrevisionMethode {
  if (consoJour == null) return { consoJour: null, stockPrevu: null, ecartL: null, ecartJours: null };
  const stockPrevu = depart + entrees - consoJour * jours;
  return { consoJour, stockPrevu, ecartL: stockPrevu - mesure, ecartJours: null }; // jours : posés une fois la conso du site connue
}

/**
 * Livraison ou mouvement trop près de la visite : on ne sait pas s'il est déjà
 * dans la jauge (l'heure de saisie n'est pas l'heure de livraison).
 */
const visiteAmbigue = (ev: PointStock[], v: PointStock) =>
  ev.some((e) => Math.abs(e.litres) >= LIVRAISON_MIN_L && Math.abs(e.date.getTime() - v.date.getTime()) < AMBIGU_MS);

/**
 * BILAN DE CUVE : gasoil réellement sorti de la cuve par jour, d'après les
 * jauges et les livraisons des `BILAN_NB_INTERVALLES` derniers intervalles
 * exploitables connus à `au` (120 jours au plus). Total des litres ÷ total des
 * jours : un intervalle court, dominé par le bruit de jauge, pèse peu.
 *
 * Une visite ambiguë est sautée (l'intervalle s'étend jusqu'à la suivante). Sont
 * écartés les intervalles finissant cuve vide (la vraie conso est inconnue) et
 * les remontées sans livraison enregistrée. Null si rien d'exploitable ; 0 est
 * une vraie réponse (groupe qui n'a pas tourné).
 */
export function consoBilanCuve(visites: PointStock[], evenements: PointStock[], au: Date): number | null {
  const debut = au.getTime() - FENETRE_HISTORIQUE_JOURS * DAY;
  const sures = visites.filter((v) => v.date.getTime() >= debut && v.date <= au && !visiteAmbigue(evenements.filter((e) => e.date <= au), v));
  let litres = 0, jours = 0, nb = 0;
  for (let i = sures.length - 1; i >= 1 && nb < BILAN_NB_INTERVALLES; i--) {
    const [a, b] = [sures[i - 1], sures[i]];
    const j = (b.date.getTime() - a.date.getTime()) / DAY;
    const sorti = a.litres + entreesEntre(evenements, a.date, b.date) - b.litres;
    if (j < 1 || b.litres <= SEUIL_VIDE_L || sorti < -TOLERANCE_REMONTEE_L) continue;
    litres += sorti;
    jours += j;
    nb += 1;
  }
  return nb ? Math.max(0, litres / jours) : null;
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
    const est = estimerConsoJour({
      releves: connus,
      litresParHeureTheorique: d.theorique.litresParHeure,
      heuresJourTheorique: d.theorique.heuresJourTheorique,
      heuresJourRegion: d.heuresRegionAu(t0.date),
      nbGroupes: d.theorique.nbGroupes,
      groupesActifs: d.groupesActifs,
    });
    const consoPlateforme = est.consoJour > 0 ? est.consoJour : d.theorique.consoTheoriqueJour;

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
        PLATEFORME: essai(positive(consoPlateforme)),
        BILAN_CUVE: essai(consoBilanCuve(d.visites, d.evenements, t0.date)),
        DERNIER_INTERVALLE: essai(consoDernier),
        THEORIQUE: essai(positive(d.theorique.consoTheoriqueJour)),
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
