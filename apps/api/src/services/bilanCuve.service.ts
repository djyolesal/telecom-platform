import { PointStock } from './stockCourant.service';

/**
 * BILAN DE CUVE : la consommation d'un site d'après ce qui est réellement sorti
 * de sa cuve (jauges des visites + livraisons et mouvements), sans passer par
 * les heures de marche. Fonctions pures.
 *
 * Adopté le 23/12/2026 comme source première des prévisions, sur mesure des
 * données de production (08 à 12/2026, mêmes visites) : erreur médiane de 5,4
 * jours contre 10,8 pour « débit × heures », 2,3 contre 8,6 sur les sites
 * 100 % gasoil, et deux fois moins de fausses alertes de cuve vide.
 * Contre-épreuve à tout moment : scripts/mesurerPrecisionPrevisions.
 */

const DAY = 86_400_000;
/** Historique pris en compte par les prévisions (relevés, jauges, livraisons). */
export const FENETRE_HISTORIQUE_JOURS = 120;
/** Nombre d'intervalles retenus, les plus récents. */
const NB_INTERVALLES = 3;
/** Seuil sous lequel une cuve est tenue pour vide à la mesure : la vraie conso est alors inconnue. */
export const SEUIL_VIDE_L = 50;
/** Remontée inexpliquée tolérée (bruit de jauge) avant de soupçonner une livraison non enregistrée. */
export const TOLERANCE_REMONTEE_L = 100;
/** Livraison trop près d'une visite : on ne sait pas de quel côté de la jauge elle tombe (heure de saisie). */
const AMBIGU_MS = DAY;
const LIVRAISON_MIN_L = 100;
/** En dessous, le groupe est tenu pour arrêté : bruit de jauge, pas une consommation. */
const CONSO_NULLE_L_JOUR = 0.1;

/**
 * Niveaux de cuve exploitables : un par jour (le dernier relevé du jour qui porte
 * un volume), sans les jauges impossibles (au-delà de la cuve, comme dans les
 * stocks mensuels). `releves` triés par date.
 */
export function visitesCuve(releves: { date: Date; litres: number | null }[], capacite: number | null): PointStock[] {
  const parJour = new Map<string, PointStock>();
  for (const r of releves) if (r.litres != null) parJour.set(r.date.toISOString().slice(0, 10), { date: r.date, litres: r.litres });
  return [...parJour.values()]
    .filter((v) => v.litres >= 0 && (capacite == null || capacite <= 0 || v.litres <= capacite * 1.1))
    .sort((a, b) => a.date.getTime() - b.date.getTime());
}

export const entreesEntre = (ev: PointStock[], a: Date, b: Date) =>
  ev.filter((e) => e.date > a && e.date <= b).reduce((s, e) => s + e.litres, 0);

/**
 * Livraison ou mouvement trop près de la visite : on ne sait pas s'il est déjà
 * dans la jauge (l'heure de saisie n'est pas l'heure de livraison).
 */
export const visiteAmbigue = (ev: PointStock[], v: PointStock) =>
  ev.some((e) => Math.abs(e.litres) >= LIVRAISON_MIN_L && Math.abs(e.date.getTime() - v.date.getTime()) < AMBIGU_MS);

/**
 * Gasoil sorti de la cuve par jour, sur les `NB_INTERVALLES` derniers intervalles
 * exploitables connus à `au`. Total des litres ÷ total des jours : un intervalle
 * court, dominé par le bruit de jauge, pèse peu.
 *
 * Une visite ambiguë est sautée (l'intervalle s'étend jusqu'à la suivante). Sont
 * écartés les intervalles finissant cuve vide (la vraie conso est inconnue) et
 * les remontées sans livraison enregistrée. Null si rien d'exploitable ; 0 est
 * une vraie réponse (groupe qui n'a pas tourné).
 */
export function consoBilanCuve(visites: PointStock[], evenements: PointStock[], au: Date): number | null {
  const debut = au.getTime() - FENETRE_HISTORIQUE_JOURS * DAY;
  const connus = evenements.filter((e) => e.date <= au);
  const sures = visites.filter((v) => v.date.getTime() >= debut && v.date <= au && !visiteAmbigue(connus, v));
  let litres = 0, jours = 0, nb = 0;
  for (let i = sures.length - 1; i >= 1 && nb < NB_INTERVALLES; i--) {
    const [a, b] = [sures[i - 1], sures[i]];
    const j = (b.date.getTime() - a.date.getTime()) / DAY;
    const sorti = a.litres + entreesEntre(connus, a.date, b.date) - b.litres;
    if (j < 1 || b.litres <= SEUIL_VIDE_L || sorti < -TOLERANCE_REMONTEE_L) continue;
    litres += sorti;
    jours += j;
    nb += 1;
  }
  if (!nb) return null;
  const conso = litres / jours;
  return conso < CONSO_NULLE_L_JOUR ? 0 : conso;
}
