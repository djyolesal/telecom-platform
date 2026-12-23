import { prisma } from '../config/database';
import { forecastSites } from './replenishment.service';
import { stockEtDates } from './stockCourant.service';
import { calculerDuParSite } from './conformiteTaches.service';
import { getNum } from './settings.service';
import { libellePowerConfig, libelleStatutGE } from '../utils/energy';
import { L_NIVEAU_CUVE, L_TYPE_MAINTENANCE } from '../utils/libelles';
import { colonnesSelonRole } from '../utils/exporter';
import { Intervalle, minutesUnion, pousser } from '../utils/intervals';

/**
 * VUE DU PARC : une ligne par site, des colonnes au choix prises dans tous les
 * domaines (carburant, groupe, maintenance, incidents, qualité des données).
 *
 * Aucun chiffre n'est recalculé ici : stock et rupture viennent de la prévision
 * de réapprovisionnement, le dû du mois du moteur de conformité, la durée de
 * coupure de l'union d'intervalles du rapport de disponibilité. Cette page ne
 * doit jamais devenir une deuxième version d'un chiffre publié ailleurs.
 */

export type TypeColonne = 'texte' | 'nombre' | 'date' | 'booleen';

export interface ColonneParc {
  key: string;
  header: string;
  rubrique: string;
  type: TypeColonne;
  width?: number;
  /** Explication courte, affichée au survol. */
  aide?: string;
  /** Équipes internes seulement (même règle que les pages d'origine). */
  interne?: boolean;
}

const JOUR = 86_400_000;

const SITE = 'Site';
const CARBURANT = 'Carburant';
const GE = 'Groupe électrogène';
const MAINTENANCE = 'Maintenance';
const RESEAU = 'Incidents et réseau';
const QUALITE = 'Qualité des données';

export const COLONNES_PARC: ColonneParc[] = [
  // `code` : retiré hors ADMIN par colonnesSelonRole (règle commune des exports).
  { key: 'code', header: 'Code', rubrique: SITE, type: 'texte', width: 12 },
  { key: 'nom', header: 'Site', rubrique: SITE, type: 'texte', width: 26 },
  { key: 'region', header: 'Région', rubrique: SITE, type: 'texte', width: 14 },
  { key: 'ville', header: 'Ville', rubrique: SITE, type: 'texte', width: 16 },
  { key: 'zone', header: 'Zone de maintenance', rubrique: SITE, type: 'texte', width: 18 },
  { key: 'lot', header: 'Lot', rubrique: SITE, type: 'texte', width: 12 },
  { key: 'prestataire', header: 'Prestataire', rubrique: SITE, type: 'texte', width: 24, aide: 'Titulaires du lot du site et de son lot solaire' },
  { key: 'energie', header: "Type d'énergie", rubrique: SITE, type: 'texte', width: 18 },
  { key: 'typeSite', header: 'Type de site', rubrique: SITE, type: 'texte', width: 16 },
  { key: 'typePylone', header: 'Type de pylône', rubrique: SITE, type: 'texte', width: 16 },
  { key: 'dateMiseEnService', header: 'Mise en service', rubrique: SITE, type: 'date', width: 14 },
  { key: 'gardien', header: 'Gardien', rubrique: SITE, type: 'booleen', width: 10 },
  { key: 'accesPickup', header: 'Accès pickup', rubrique: SITE, type: 'booleen', width: 12, aide: 'Livraison par pickup, accès difficile au camion' },
  { key: 'telephone', header: 'Téléphone du site', rubrique: SITE, type: 'texte', width: 18 },

  { key: 'stockEstime', header: 'Stock estimé (L)', rubrique: CARBURANT, type: 'nombre', width: 14, aide: 'Dernier stock connu moins la consommation écoulée depuis' },
  { key: 'stockUtile', header: 'Gasoil utilisable (L)', rubrique: CARBURANT, type: 'nombre', width: 17, aide: 'Stock estimé moins le gasoil sous le robinet de sortie, que le groupe ne peut pas utiliser' },
  { key: 'niveauCuve', header: 'Niveau de cuve', rubrique: CARBURANT, type: 'texte', width: 16, aide: 'Sous le robinet : cuve vide pour le groupe. Sous la réserve : à livrer même si l\'autonomie est longue' },
  { key: 'stockConnu', header: 'Dernier stock connu (L)', rubrique: CARBURANT, type: 'nombre', width: 18, aide: 'Dernière mesure, plus les livraisons et mouvements depuis' },
  { key: 'dateMesure', header: 'Mesuré le', rubrique: CARBURANT, type: 'date', width: 13 },
  { key: 'capaciteCuve', header: 'Capacité cuve (L)', rubrique: CARBURANT, type: 'nombre', width: 15 },
  { key: 'remplissage', header: 'Remplissage (%)', rubrique: CARBURANT, type: 'nombre', width: 14, aide: 'Stock estimé rapporté à la capacité de la cuve' },
  { key: 'dernierDepotage', header: 'Dernier dépotage', rubrique: CARBURANT, type: 'date', width: 15 },
  { key: 'volumeDepotage', header: 'Volume dépoté (L)', rubrique: CARBURANT, type: 'nombre', width: 15, aide: 'Volume du dernier dépotage' },
  { key: 'consoJour', header: 'Conso/jour (L)', rubrique: CARBURANT, type: 'nombre', width: 13 },
  { key: 'sourceConso', header: 'Origine de la conso', rubrique: CARBURANT, type: 'texte', width: 17, aide: 'Bilan de cuve (jauges et livraisons), mesurée au compteur, déduite des relevés, régionale ou théorique' },
  { key: 'autonomie', header: 'Autonomie (j)', rubrique: CARBURANT, type: 'nombre', width: 13, aide: 'Sur le gasoil utilisable, au-dessus du robinet' },
  { key: 'dateRupture', header: 'Rupture probable', rubrique: CARBURANT, type: 'date', width: 15 },
  { key: 'quantiteALivrer', header: 'Quantité à livrer (L)', rubrique: CARBURANT, type: 'nombre', width: 17, interne: true },
  { key: 'priorite', header: 'Priorité de livraison', rubrique: CARBURANT, type: 'texte', width: 17, interne: true },

  { key: 'statutGE', header: 'Rôle du GE', rubrique: GE, type: 'texte', width: 14 },
  { key: 'puissanceGE', header: 'Puissance GE (kVA)', rubrique: GE, type: 'nombre', width: 15, aide: 'Somme des groupes en service' },
  { key: 'marqueGE', header: 'Marque GE', rubrique: GE, type: 'texte', width: 15 },
  { key: 'indexGE', header: 'Index heures GE', rubrique: GE, type: 'nombre', width: 14, aide: "Dernier index relevé au compteur d'heures (groupe n° 1)" },
  { key: 'indexGE2', header: 'Index heures GE n° 2', rubrique: GE, type: 'nombre', width: 16 },
  { key: 'dateIndexGE', header: 'Index relevé le', rubrique: GE, type: 'date', width: 14 },
  { key: 'heuresGEJour', header: 'Marche GE (h/jour)', rubrique: GE, type: 'nombre', width: 15 },
  { key: 'derniereVidange', header: 'Dernière vidange', rubrique: GE, type: 'date', width: 15, aide: 'La plus ancienne si le site a plusieurs groupes' },
  { key: 'heuresAvantVidange', header: 'Heures avant vidange', rubrique: GE, type: 'nombre', width: 16, aide: 'Négatif : vidange dépassée. Groupe le plus avancé du site' },

  { key: 'derniereMaintenance', header: 'Dernière maintenance', rubrique: MAINTENANCE, type: 'date', width: 17 },
  { key: 'typeMaintenance', header: 'Type (dernière)', rubrique: MAINTENANCE, type: 'texte', width: 14 },
  { key: 'technicien', header: 'Technicien (dernière)', rubrique: MAINTENANCE, type: 'texte', width: 22 },
  { key: 'dernierePreventive', header: 'Dernière préventive', rubrique: MAINTENANCE, type: 'date', width: 16 },
  { key: 'derniereCurative', header: 'Dernière curative', rubrique: MAINTENANCE, type: 'date', width: 15 },
  { key: 'prochaineMaintenance', header: 'Prochaine planifiée', rubrique: MAINTENANCE, type: 'date', width: 16 },
  { key: 'planifieesEnRetard', header: 'Planifiées en retard', rubrique: MAINTENANCE, type: 'nombre', width: 16, aide: 'Interventions dont la date prévue est passée, non commencées' },
  { key: 'tachesDues', header: 'Tâches dues ce mois', rubrique: MAINTENANCE, type: 'nombre', width: 16, aide: 'Contrat passif' },
  { key: 'tachesFaites', header: 'Tâches faites ce mois', rubrique: MAINTENANCE, type: 'nombre', width: 17, aide: 'Contrat passif' },
  { key: 'tachesRestantes', header: 'Tâches restantes ce mois', rubrique: MAINTENANCE, type: 'nombre', width: 19, aide: 'Dues, non faites et non justifiées' },

  { key: 'incidentsOuverts', header: 'Incidents ouverts', rubrique: RESEAU, type: 'nombre', width: 14 },
  { key: 'dernierIncident', header: 'Dernier incident', rubrique: RESEAU, type: 'date', width: 14 },
  { key: 'incidents30j', header: 'Incidents (30 j)', rubrique: RESEAU, type: 'nombre', width: 13 },
  { key: 'coupureEnCours', header: 'Coupure en cours', rubrique: RESEAU, type: 'booleen', width: 14 },
  { key: 'coupures30j', header: 'Coupures (30 j)', rubrique: RESEAU, type: 'nombre', width: 13, aide: 'Lignes du suivi réseau, une par technologie touchée' },
  { key: 'dureeCoupures30j', header: 'Durée coupures 30 j (h)', rubrique: RESEAU, type: 'nombre', width: 18, aide: 'Plusieurs technologies coupées en même temps ne comptent qu\'une fois' },

  { key: 'derniereVisite', header: 'Dernière visite', rubrique: QUALITE, type: 'date', width: 14, aide: 'Intervention terminée, relevé ou dépotage' },
  { key: 'joursSansVisite', header: 'Jours sans visite', rubrique: QUALITE, type: 'nombre', width: 14 },
  { key: 'saisiesAVerifier', header: 'Saisies à vérifier', rubrique: QUALITE, type: 'nombre', width: 14, interne: true },
  { key: 'inaccessibleDepuis', header: 'Inaccessible depuis', rubrique: QUALITE, type: 'date', width: 16 },
];

/** Colonnes ouvertes au compte : code du site ADMIN seul, colonnes internes hors prestataire. */
export function colonnesPermises(role: string | undefined, prestataire: boolean): ColonneParc[] {
  return (colonnesSelonRole(COLONNES_PARC, role) as ColonneParc[]).filter((c) => !(prestataire && c.interne));
}

export type Valeur = string | number | boolean | null;
export type Niveau = 'rouge' | 'orange';
export interface LigneParc {
  siteId: string;
  valeurs: Record<string, Valeur>;
  /** Couleur d'alerte par colonne (absente : rien à signaler). */
  alertes: Record<string, Niveau>;
}

// ─── Filtres et tri (fonctions pures, partagées par l'écran et l'export) ───

export type Operateur = 'contient' | 'max' | 'min' | 'plusde' | 'moinsde' | 'dans' | 'oui' | 'non' | 'vide' | 'rempli';
export interface FiltreParc { cle: string; op: Operateur; valeur: string }

const OPS: Record<TypeColonne, Operateur[]> = {
  texte: ['contient', 'vide', 'rempli'],
  nombre: ['max', 'min', 'vide', 'rempli'],
  date: ['plusde', 'moinsde', 'dans', 'vide', 'rempli'],
  booleen: ['oui', 'non'],
};
const SANS_VALEUR = new Set<Operateur>(['vide', 'rempli', 'oui', 'non']);

/**
 * Lit « cle~op~valeur|cle~op~valeur ». Un filtre illisible ou sur une colonne
 * interdite au compte est ÉCARTÉ : filtrer sur une colonne masquée permettrait
 * d'en deviner le contenu.
 */
export function lireFiltres(brut: unknown, colonnes: ColonneParc[]): FiltreParc[] {
  if (typeof brut !== 'string' || !brut) return [];
  const parCle = new Map(colonnes.map((c) => [c.key, c]));
  const out: FiltreParc[] = [];
  for (const morceau of brut.split('|').slice(0, 20)) {
    const [cle, op, ...reste] = morceau.split('~');
    const valeur = reste.join('~').trim();
    const col = parCle.get(cle);
    if (!col || !OPS[col.type].includes(op as Operateur)) continue;
    if (!SANS_VALEUR.has(op as Operateur)) {
      if (!valeur) continue;
      if (col.type !== 'texte' && !Number.isFinite(Number(valeur))) continue;
    }
    out.push({ cle, op: op as Operateur, valeur });
  }
  return out;
}

/** Ce qu'une vue enregistrée retient : les mêmes clés que l'adresse de la page. */
export interface EtatVue { cols: string; f: string; tri: string; region: string; zone: string; prestataire: string; energie: string }

/**
 * Nettoie l'état d'une vue avant de l'enregistrer : colonnes inconnues ou
 * interdites à l'auteur retirées, filtres illisibles écartés, tri vérifié.
 */
export function normaliserEtat(brut: unknown, colonnes: ColonneParc[]): EtatVue {
  const b = (brut && typeof brut === 'object' ? brut : {}) as Record<string, unknown>;
  const texte = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 120) : '');
  const voulues = new Set(typeof b.cols === 'string' ? b.cols.split(',') : []);
  const [cle, sens] = typeof b.tri === 'string' ? b.tri.split(':') : [];
  return {
    cols: colonnes.filter((c) => c.key !== 'nom' && voulues.has(c.key)).map((c) => c.key).join(','),
    f: lireFiltres(b.f, colonnes).map((x) => `${x.cle}~${x.op}~${x.valeur.slice(0, 120)}`).join('|'),
    tri: colonnes.some((c) => c.key === cle) ? `${cle}:${sens === 'desc' ? 'desc' : 'asc'}` : '',
    region: texte(b.region), zone: texte(b.zone), prestataire: texte(b.prestataire), energie: texte(b.energie),
  };
}

/** Minuscules sans accents : « lome » trouve « Lomé ». */
const plat = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

export function passeFiltre(v: Valeur | undefined, f: FiltreParc, maintenant: Date): boolean {
  const vide = v == null || v === '';
  switch (f.op) {
    case 'vide': return vide;
    case 'rempli': return !vide;
    case 'oui': return v === true;
    case 'non': return v !== true;
    case 'contient': return plat(v).includes(plat(f.valeur));
    case 'max': return !vide && Number(v) <= Number(f.valeur);
    case 'min': return !vide && Number(v) >= Number(f.valeur);
    // JAMAIS FAIT = pire que fait il y a longtemps : « plus de 30 jours » garde
    // les sites sans date, sinon le site jamais visité échappe au contrôle.
    case 'plusde': return vide || (maintenant.getTime() - new Date(String(v)).getTime()) / JOUR > Number(f.valeur);
    case 'moinsde': {
      if (vide) return false;
      const j = (maintenant.getTime() - new Date(String(v)).getTime()) / JOUR;
      return j >= 0 && j <= Number(f.valeur);
    }
    // Échéance : déjà dépassée comprise (une rupture passée reste à traiter).
    case 'dans': return !vide && (new Date(String(v)).getTime() - maintenant.getTime()) / JOUR <= Number(f.valeur);
    default: return true;
  }
}

/** Tri « cle:asc|desc » ; les cases vides restent toujours en fin de liste. */
export function trier(lignes: LigneParc[], tri: unknown, colonnes: ColonneParc[]): LigneParc[] {
  const [cle, sens] = typeof tri === 'string' ? tri.split(':') : [];
  const col = colonnes.find((c) => c.key === cle) ?? colonnes.find((c) => c.key === 'nom')!;
  const dir = col.key === cle && sens === 'desc' ? -1 : 1;
  const nom = (l: LigneParc) => String(l.valeurs.nom ?? '');
  return [...lignes].sort((a, b) => {
    const va = a.valeurs[col.key]; const vb = b.valeurs[col.key];
    const ea = va == null || va === ''; const eb = vb == null || vb === '';
    if (ea !== eb) return ea ? 1 : -1;
    let c = 0;
    if (!ea) {
      c = col.type === 'nombre' || col.type === 'booleen'
        ? Number(va) - Number(vb)
        : String(va).localeCompare(String(vb), 'fr', { sensitivity: 'base', numeric: true });
    }
    return c !== 0 ? c * dir : nom(a).localeCompare(nom(b), 'fr', { numeric: true });
  });
}

export interface CriteresParc {
  search?: string; region?: string; zone?: string; prestataire?: string; energie?: string;
  filtres: FiltreParc[];
}

export function filtrer(lignes: LigneParc[], c: CriteresParc, maintenant: Date): LigneParc[] {
  const q = plat(c.search?.trim());
  return lignes.filter((l) => {
    const v = l.valeurs;
    if (q && !plat(v.nom).includes(q) && !plat(v.ville).includes(q)) return false;
    if (c.region && v.region !== c.region) return false;
    if (c.zone && (v.zone ?? 'Sans zone') !== c.zone) return false;
    if (c.prestataire && !String(v.prestataire ?? '').split(' / ').includes(c.prestataire)) return false;
    if (c.energie && v.energie !== c.energie) return false;
    return c.filtres.every((f) => passeFiltre(v[f.cle], f, maintenant));
  });
}

/** Couleurs d'alerte : une seule définition pour toutes les vues. */
export function alertesDe(
  v: Record<string, Valeur>,
  priorite: string | null,
  s: { fraicheurJours: number; intervalleVidange: number },
  maintenant: Date,
): Record<string, Niveau> {
  const a: Record<string, Niveau> = {};
  const niveau = priorite === 'CRITIQUE' ? 'rouge' : priorite === 'URGENT' ? 'orange' : null;
  if (niveau) for (const k of ['stockEstime', 'stockUtile', 'remplissage', 'autonomie', 'dateRupture', 'priorite']) a[k] = niveau;
  if (v.dateMesure && (maintenant.getTime() - new Date(String(v.dateMesure)).getTime()) / JOUR > s.fraicheurJours) a.dateMesure = 'orange';
  const h = v.heuresAvantVidange;
  if (typeof h === 'number') {
    if (h <= 0) a.heuresAvantVidange = 'rouge';
    else if (h <= s.intervalleVidange * 0.2) a.heuresAvantVidange = 'orange';
  }
  // Contrat mensuel : au-delà de 30 jours une visite manque, au-delà de 60 deux.
  const j = v.joursSansVisite;
  if (j == null || Number(j) > 60) { a.joursSansVisite = 'rouge'; a.derniereVisite = 'rouge'; }
  else if (Number(j) > 30) { a.joursSansVisite = 'orange'; a.derniereVisite = 'orange'; }
  if (v.coupureEnCours === true) a.coupureEnCours = 'rouge';
  for (const k of ['planifieesEnRetard', 'incidentsOuverts', 'saisiesAVerifier']) if (Number(v[k] ?? 0) > 0) a[k] = 'orange';
  if (v.inaccessibleDepuis) a.inaccessibleDepuis = 'orange';
  return a;
}

// ─── Assemblage ───

const iso = (d?: Date | null) => (d ? d.toISOString() : null);
const arrondi = (x: number, d = 0) => Math.round(x * 10 ** d) / 10 ** d;
const plusRecente = (...ds: (Date | null | undefined)[]): Date | null =>
  ds.reduce<Date | null>((m, d) => (d && (!m || d > m) ? d : m), null);

const L_SOURCE: Record<string, string> = {
  bilan: 'Bilan de cuve', horametre: 'Mesurée', historique: 'Historique', regional: 'Régionale', theorique: 'Théorique',
};
const L_PRIORITE: Record<string, string> = { CRITIQUE: 'Critique', URGENT: 'Urgent', A_PLANIFIER: 'À planifier' };

/**
 * Toutes les lignes visibles par le compte, toutes colonnes remplies.
 * `siteWhere` : sitePerimetre ; `maintenanceWhere` : contratMaintenancePerimetre ;
 * `prestataireId` : borne le dû contractuel aux lots passifs du prestataire.
 */
export async function construireVueParc(opts: {
  siteWhere: Record<string, unknown>;
  maintenanceWhere: Record<string, unknown>;
  prestataireId: string | null;
  maintenant?: Date;
}): Promise<LigneParc[]> {
  const maintenant = opts.maintenant ?? new Date();
  const aujourdhui = new Date(Date.UTC(maintenant.getUTCFullYear(), maintenant.getUTCMonth(), maintenant.getUTCDate()));
  const debutMois = new Date(Date.UTC(maintenant.getUTCFullYear(), maintenant.getUTCMonth(), 1));
  const finMois = new Date(Date.UTC(maintenant.getUTCFullYear(), maintenant.getUTCMonth() + 1, 1));
  const il30j = new Date(maintenant.getTime() - 30 * JOUR);

  const assignations = { select: { scope: true, prestataireId: true, dateDebut: true, dateFin: true, prestataire: { select: { nom: true } } } };
  const sites = await prisma.site.findMany({
    where: { isActive: true, ...opts.siteWhere },
    select: {
      id: true, code: true, nom: true, region: true, ville: true, powerConfig: true, statutGE: true,
      puissanceGEkva: true, typeSite: true, typePylone: true, dateMiseEnService: true, hasGardien: true,
      accesPickup: true, telephoneSite: true, cuveVolumeLitres: true, hasClimatiseur: true, hasExtincteurs: true,
      zoneMaintenance: { select: { nom: true } },
      lot: { select: { code: true, assignments: assignations } },
      lotSolaire: { select: { code: true, assignments: assignations } },
      groupes: {
        where: { isActive: true }, orderBy: { numero: 'asc' },
        select: { id: true, numero: true, puissanceKva: true, marque: true, indexHeuresDerniereVidange: true, dateDerniereVidange: true },
      },
    },
  });
  if (!sites.length) return [];
  const ids = sites.map((s) => s.id);
  const surSites = { siteId: { in: ids } };
  const terminee = { ...surSites, statut: 'TERMINEE' as const, invalideeLe: null, dateFin: { not: null } };
  const enContrat = Object.keys(opts.maintenanceWhere).length ? { AND: [opts.maintenanceWhere] } : {};

  // Dû du mois : sites dont le lot passif est attribué ce mois-ci (règle du
  // rapport de conformité) ; un prestataire ne lit que le dû de SES lots.
  const avecDu = sites.filter((s) => (s.lot?.assignments ?? []).some((a) =>
    (a.scope === 'PASSIVE' || a.scope === 'LES_DEUX')
    && (!a.dateFin || a.dateFin >= debutMois) && (!a.dateDebut || a.dateDebut < finMois)
    && (!opts.prestataireId || a.prestataireId === opts.prestataireId)));
  const cleMois = debutMois.toISOString().slice(0, 7);

  const [
    forecasts, stocks, du, maxMaint, planifiees, enRetard, maxDepot, maxReleve, releveGE,
    incOuverts, incDerniers, inc30, coupures, anomalies, inaccessibles, typesSite, typesPylone,
  ] = await Promise.all([
    forecastSites({ all: true }),
    stockEtDates(),
    calculerDuParSite(avecDu, [cleMois], cleMois),
    prisma.maintenance.groupBy({ by: ['siteId', 'type'], where: { ...terminee, ...enContrat }, _max: { dateFin: true } }),
    prisma.maintenance.groupBy({ by: ['siteId'], where: { ...surSites, ...enContrat, statut: 'PLANIFIEE', datePlanifiee: { gte: aujourdhui } }, _min: { datePlanifiee: true } }),
    prisma.maintenance.groupBy({ by: ['siteId'], where: { ...surSites, ...enContrat, statut: 'PLANIFIEE', datePlanifiee: { lt: aujourdhui } }, _count: { _all: true } }),
    prisma.depotage.groupBy({ by: ['siteId'], where: surSites, _max: { dateDepotage: true } }),
    prisma.releveEnergie.groupBy({ by: ['siteId'], where: surSites, _max: { dateReleve: true } }),
    // Dernier index par groupe ; groupeId null = relevé de site à un seul GE.
    prisma.releveEnergie.groupBy({
      by: ['siteId', 'groupeId'], where: { ...surSites, source: 'GE', indexHeuresGE: { not: null } }, _max: { dateReleve: true },
    }),
    prisma.incident.groupBy({ by: ['siteId'], where: { ...surSites, statut: { in: ['OUVERT', 'EN_COURS'] } }, _count: { _all: true } }),
    prisma.incident.groupBy({ by: ['siteId'], where: surSites, _max: { dateOuverture: true } }),
    prisma.incident.groupBy({ by: ['siteId'], where: { ...surSites, dateOuverture: { gte: il30j } }, _count: { _all: true } }),
    prisma.coupureReseau.findMany({
      where: {
        ...surSites, dateDebut: { lte: maintenant },
        OR: [{ dateFin: null }, { dateFin: { gte: il30j } }],
        // Même règle que la disponibilité publiée : une détection automatique
        // ne compte qu'une fois prise en charge par le NOC.
        AND: [{ OR: [{ source: { not: 'OSS' } }, { priseEnChargePar: { not: null } }] }],
      },
      select: { siteId: true, dateDebut: true, dateFin: true },
    }),
    prisma.anomalieSaisie.groupBy({ by: ['siteId'], where: { ...surSites, statut: 'A_VERIFIER' }, _count: { _all: true } }),
    prisma.inaccessibiliteSite.findMany({
      where: { ...surSites, debutLe: { lte: maintenant }, OR: [{ finLe: null }, { finLe: { gte: aujourdhui } }] },
      orderBy: { debutLe: 'desc' }, select: { siteId: true, debutLe: true },
    }),
    prisma.typeSiteRef.findMany({ select: { code: true, libelle: true } }),
    prisma.typePyloneRef.findMany({ select: { code: true, libelle: true } }),
  ]);

  // Dernière intervention, dépotage et index : on relit seulement les lignes
  // aux dates trouvées, jamais l'historique complet.
  const derniere = new Map<string, { date: Date; preventive: Date | null; curative: Date | null }>();
  for (const m of maxMaint) {
    if (!m._max.dateFin) continue;
    const d = derniere.get(m.siteId) ?? { date: m._max.dateFin, preventive: null, curative: null };
    if (m._max.dateFin > d.date) d.date = m._max.dateFin;
    if (m.type === 'PREVENTIVE') d.preventive = m._max.dateFin; else d.curative = m._max.dateFin;
    derniere.set(m.siteId, d);
  }
  const datesDe = (ds: (Date | null | undefined)[]) =>
    [...new Map(ds.filter((d): d is Date => !!d).map((d) => [d.getTime(), d])).values()];
  const [detailMaint, detailDepot, detailIndex] = await Promise.all([
    prisma.maintenance.findMany({
      where: { ...terminee, ...enContrat, dateFin: { in: datesDe([...derniere.values()].map((d) => d.date)) } },
      select: { siteId: true, type: true, dateFin: true, technicien: { select: { nom: true, prenom: true } } },
    }),
    prisma.depotage.findMany({
      where: { ...surSites, dateDepotage: { in: datesDe(maxDepot.map((d) => d._max.dateDepotage)) } },
      select: { siteId: true, dateDepotage: true, volumeLitres: true },
    }),
    prisma.releveEnergie.findMany({
      where: { ...surSites, source: 'GE', indexHeuresGE: { not: null }, dateReleve: { in: datesDe(releveGE.map((r) => r._max.dateReleve)) } },
      select: { siteId: true, groupeId: true, dateReleve: true, indexHeuresGE: true },
    }),
  ]);

  const infoMaint = new Map<string, (typeof detailMaint)[number]>();
  for (const m of detailMaint) if (m.dateFin!.getTime() === derniere.get(m.siteId)?.date.getTime()) infoMaint.set(m.siteId, m);
  const dateDepot = new Map(maxDepot.map((d) => [d.siteId, d._max.dateDepotage]));
  const volDepot = new Map<string, number>();
  for (const d of detailDepot) {
    if (d.dateDepotage.getTime() === dateDepot.get(d.siteId)?.getTime()) volDepot.set(d.siteId, (volDepot.get(d.siteId) ?? 0) + Number(d.volumeLitres));
  }
  const cleGE = (siteId: string, groupeId: string | null) => `${siteId}:${groupeId ?? ''}`;
  const dateIndex = new Map(releveGE.map((r) => [cleGE(r.siteId, r.groupeId), r._max.dateReleve]));
  const index = new Map<string, { valeur: number; date: Date }>();
  for (const r of detailIndex) {
    const k = cleGE(r.siteId, r.groupeId);
    if (dateIndex.get(k)?.getTime() === r.dateReleve.getTime()) index.set(k, { valeur: Number(r.indexHeuresGE), date: r.dateReleve });
  }

  const compte = (rs: { siteId: string; _count: { _all: number } }[]) => new Map(rs.map((r) => [r.siteId, r._count._all]));
  const [nRetard, nOuverts, n30, nAnomalies] = [compte(enRetard), compte(incOuverts), compte(inc30), compte(anomalies)];
  const prochaine = new Map(planifiees.map((p) => [p.siteId, p._min.datePlanifiee]));
  const dernierInc = new Map(incDerniers.map((p) => [p.siteId, p._max.dateOuverture]));
  const dernierReleve = new Map(maxReleve.map((p) => [p.siteId, p._max.dateReleve]));
  const prevision = new Map(forecasts.map((f) => [f.siteId, f]));
  const inaccessible = new Map(inaccessibles.map((i) => [i.siteId, i.debutLe]));
  const lSite = new Map(typesSite.map((t) => [t.code, t.libelle]));
  const lPylone = new Map(typesPylone.map((t) => [t.code, t.libelle]));
  const iv = new Map<string, Intervalle[]>();
  const nCoupures = new Map<string, number>();
  const enCours = new Set<string>();
  for (const c of coupures) {
    pousser(iv, c.siteId, { debut: c.dateDebut < il30j ? il30j : c.dateDebut, fin: c.dateFin && c.dateFin < maintenant ? c.dateFin : maintenant });
    nCoupures.set(c.siteId, (nCoupures.get(c.siteId) ?? 0) + 1);
    if (!c.dateFin) enCours.add(c.siteId);
  }

  const intervalleVidange = getNum('ge.intervalleVidangeHeures', 250);
  const seuils = { fraicheurJours: getNum('carburant.fraicheurStockJours', 30), intervalleVidange };

  return sites.map((s) => {
    const f = prevision.get(s.id);
    const m = derniere.get(s.id);
    const im = infoMaint.get(s.id);
    const capacite = s.cuveVolumeLitres != null ? Number(s.cuveVolumeLitres) : null;
    // Repli : un site livré mais jamais mesuré n'est connu que de la prévision.
    const connu = stocks.stock.get(s.id) ?? f?.stockMesure;
    const prestataires = [...new Set([...(s.lot?.assignments ?? []), ...(s.lotSolaire?.assignments ?? [])]
      .filter((a) => !a.dateFin || a.dateFin >= aujourdhui).map((a) => a.prestataire.nom))];

    const idx = (i: number) => {
      const g = s.groupes[i];
      if (!g) return null;
      return index.get(cleGE(s.id, g.id)) ?? (s.groupes.length === 1 ? index.get(cleGE(s.id, null)) ?? null : null);
    };
    // Reste avant vidange : le groupe le plus avancé. Sans vidange enregistrée,
    // pas de point de départ, donc pas de chiffre (même règle que l'alerte).
    const restes = s.groupes.flatMap((g, i) => (g.indexHeuresDerniereVidange != null && idx(i)
      ? [intervalleVidange - Math.max(0, idx(i)!.valeur - Number(g.indexHeuresDerniereVidange))] : []));
    const vidanges = s.groupes.flatMap((g) => (g.dateDerniereVidange ? [g.dateDerniereVidange.getTime()] : []));

    const dm = du.get(s.id)?.parMois.get(cleMois);
    const visite = plusRecente(m?.date, dernierReleve.get(s.id), dateDepot.get(s.id));

    const valeurs: Record<string, Valeur> = {
      code: s.code, nom: s.nom, region: s.region, ville: s.ville,
      zone: s.zoneMaintenance?.nom ?? null,
      lot: [s.lot?.code, s.lotSolaire?.code].filter(Boolean).join(' / ') || null,
      prestataire: prestataires.join(' / ') || null,
      energie: libellePowerConfig(s.powerConfig),
      typeSite: s.typeSite ? lSite.get(s.typeSite) ?? s.typeSite : null,
      typePylone: s.typePylone ? lPylone.get(s.typePylone) ?? s.typePylone : null,
      dateMiseEnService: iso(s.dateMiseEnService),
      gardien: s.hasGardien, accesPickup: s.accesPickup, telephone: s.telephoneSite,

      stockEstime: f?.stockActuel ?? null,
      stockUtile: f ? Math.max(0, f.stockActuel - f.fondCuve) : null,
      niveauCuve: f?.niveauCuve ? L_NIVEAU_CUVE[f.niveauCuve] : null,
      stockConnu: connu != null ? Math.round(connu) : null,
      dateMesure: iso(stocks.mesures.get(s.id)) ?? f?.derniereMesure ?? null,
      capaciteCuve: capacite,
      remplissage: f && capacite ? Math.min(100, Math.round((f.stockActuel / capacite) * 100)) : null,
      dernierDepotage: iso(dateDepot.get(s.id)),
      volumeDepotage: volDepot.has(s.id) ? Math.round(volDepot.get(s.id)!) : null,
      consoJour: f?.consoJour ?? null,
      sourceConso: f ? L_SOURCE[f.source] ?? f.source : null,
      autonomie: f?.autonomieJours ?? null,
      dateRupture: f?.dateRupture ?? null,
      quantiteALivrer: f?.quantiteRecommandee ?? null,
      priorite: f ? L_PRIORITE[f.priorite] : null,

      statutGE: libelleStatutGE(s.statutGE),
      puissanceGE: s.groupes.length ? arrondi(s.groupes.reduce((t, g) => t + Number(g.puissanceKva), 0), 1) : Number(s.puissanceGEkva) || null,
      marqueGE: [...new Set(s.groupes.map((g) => g.marque).filter(Boolean))].join(' / ') || null,
      indexGE: idx(0)?.valeur ?? null,
      indexGE2: idx(1)?.valeur ?? null,
      dateIndexGE: iso(plusRecente(idx(0)?.date, idx(1)?.date)),
      heuresGEJour: f?.heuresGEJour ?? null,
      derniereVidange: vidanges.length ? new Date(Math.min(...vidanges)).toISOString() : null,
      heuresAvantVidange: restes.length ? Math.round(Math.min(...restes)) : null,

      derniereMaintenance: iso(m?.date),
      typeMaintenance: im ? L_TYPE_MAINTENANCE[im.type] ?? im.type : null,
      technicien: im?.technicien ? `${im.technicien.prenom} ${im.technicien.nom}` : null,
      dernierePreventive: iso(m?.preventive),
      derniereCurative: iso(m?.curative),
      prochaineMaintenance: iso(prochaine.get(s.id)),
      planifieesEnRetard: nRetard.get(s.id) ?? 0,
      tachesDues: dm?.dues ?? null,
      tachesFaites: dm?.realisees ?? null,
      tachesRestantes: dm ? dm.dues - dm.realisees - dm.justifiees : null,

      incidentsOuverts: nOuverts.get(s.id) ?? 0,
      dernierIncident: iso(dernierInc.get(s.id)),
      incidents30j: n30.get(s.id) ?? 0,
      coupureEnCours: enCours.has(s.id),
      coupures30j: nCoupures.get(s.id) ?? 0,
      dureeCoupures30j: arrondi(minutesUnion(iv.get(s.id) ?? []) / 60, 1),

      derniereVisite: iso(visite),
      joursSansVisite: visite ? Math.max(0, Math.floor((maintenant.getTime() - visite.getTime()) / JOUR)) : null,
      saisiesAVerifier: nAnomalies.get(s.id) ?? 0,
      inaccessibleDepuis: iso(inaccessible.get(s.id)),
    };
    return { siteId: s.id, valeurs, alertes: alertesDe(valeurs, f?.priorite ?? null, seuils, maintenant) };
  });
}
