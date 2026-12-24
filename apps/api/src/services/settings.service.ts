import { prisma } from '../config/database';
import { env } from '../config/env';
import { GE_PARAMS } from '../utils/calculator';
import { clearMemo } from '../utils/memo';
import { logger } from '../utils/logger';

/**
 * Surcouche de paramètres : les valeurs éditées en base (SystemSettings) priment
 * sur les défauts (variables d'environnement / constantes), sans redéploiement.
 * Cache mémoire rechargé au démarrage et après chaque mise à jour admin.
 */
const cache = new Map<string, unknown>();

export async function loadSettings(): Promise<void> {
  try {
    const rows = await prisma.systemSettings.findMany();
    cache.clear();
    for (const r of rows) cache.set(r.key, r.value);
    clearMemo(); // les seuils changent → purge les agrégats mémoïsés (effet immédiat)
    logger.info(`[settings] ${rows.length} paramètre(s) chargé(s) en cache`);
  } catch (e) {
    // BDD pas encore prête au boot → on garde les défauts, rechargé plus tard.
    logger.warn('[settings] chargement différé (défauts utilisés):', e);
  }
}

/** Valeur brute d'un paramètre (Json) — null si absente. */
export function getRaw(key: string): unknown {
  return cache.get(key) ?? null;
}

/**
 * Écriture d'un paramètre technique (ex. horodatage du dernier envoi de la
 * situation périodique) : persiste en base ET met le cache à jour.
 */
export async function setRaw(key: string, value: unknown): Promise<void> {
  await prisma.systemSettings.upsert({
    where: { key },
    update: { value: value as never },
    create: { key, value: value as never },
  });
  cache.set(key, value);
}

export function getNum(key: string, fallback: number): number {
  const v = cache.get(key);
  if (v == null) return fallback;
  const num = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(num) ? num : fallback;
}

/** Paramètres GE effectifs (défauts surchargés par SystemSettings). */
export function geParams() {
  return {
    ...GE_PARAMS,
    seuilCritiqueLitres: getNum('ge.seuilCritiqueLitres', GE_PARAMS.seuilCritiqueLitres),
    seuilFaibleLitres: getNum('ge.seuilFaibleLitres', GE_PARAMS.seuilFaibleLitres),
    prixLitreFCFA: getNum('ge.prixLitreFCFA', GE_PARAMS.prixLitreFCFA),
    // Garde-fous de repli de l'estimation conso (utilisés seulement quand un site
    // n'a ni compteur horaire ni historique ni médiane régionale exploitables).
    heuresMoisSecours: getNum('ge.heuresMoisSecours', GE_PARAMS.heuresMoisSecours),
    facteurChargeSecours: getNum('ge.facteurChargeSecours', GE_PARAMS.facteurChargeSecours),
  };
}

export interface SettingMeta { key: string; label: string; groupe: string; unite: string; defaut: number }

/** Catalogue des paramètres éditables, avec leur valeur par défaut (env/constantes). */
export function settingsCatalog(): SettingMeta[] {
  return [
    // Maintenance
    { key: 'maintenance.minDureeClotureMin', label: 'Durée min. avant clôture', groupe: 'Maintenance', unite: 'min', defaut: env.MIN_DUREE_CLOTURE_MIN },
    { key: 'maintenance.geofenceRadiusM', label: 'Rayon « sur site »', groupe: 'Maintenance', unite: 'm', defaut: env.GEOFENCE_RADIUS_M },
    { key: 'maintenance.seuilEcartGasoilPct', label: 'Tolérance écart gasoil', groupe: 'Maintenance', unite: '%', defaut: env.SEUIL_ECART_GASOIL_PCT },
    { key: 'maintenance.minPhotosMouvement', label: 'Photos min. mouvement d’actif', groupe: 'Maintenance', unite: 'photos', defaut: 2 },
    { key: 'maintenance.minPhotosCurative', label: 'Photos min. dépannage curatif', groupe: 'Maintenance', unite: 'photos', defaut: 2 },
    // 0 = facultatif. À ne relever qu'une fois le parc mobile à jour : les APK
    // qui ne savent pas joindre de photo à la déclaration sont exemptés d'office
    // (ils le déclarent par X-App-Version), mais autant que la règle devienne
    // vraie pour tout le monde au même moment.
    // Transfert et purge RETIRENT du gasoil du stock attendu : sans pièce, ce
    // sont les écritures les moins prouvées de la chaîne. 0 = pièce facultative
    // (dépannage : une purge urgente sans scanner à portée).
    { key: 'carburant.minPhotosMouvement', label: 'Photos min. de la cuve pour un mouvement déclaré sur le terrain', groupe: 'Carburant - stock', unite: 'photos', defaut: 2 },
    // 1 = le déclarant ne peut pas valider sa propre déclaration. À passer à 0
    // sur un effectif réduit où le manager est seul à pouvoir valider.
    { key: 'carburant.validationParUnTiers', label: 'Un mouvement déclaré sur le terrain doit être validé par un tiers (1 = oui)', groupe: 'Carburant - stock', unite: '', defaut: 1 },
    { key: 'carburant.justificatifMouvementObligatoire', label: 'Pièce justificative obligatoire pour un transfert ou une purge (1 = oui)', groupe: 'Carburant - stock', unite: '', defaut: 1 },
    // Réglages LUS par le code mais qui n'avaient jamais été déclarés : ils
    // fonctionnaient sur leur valeur par défaut et n'apparaissaient pas dans
    // Administration → Paramètres, donc l'exploitant ne pouvait pas y toucher —
    // ni même savoir qu'ils existaient.
    { key: 'incident.minPhotosAvant', label: 'Photos min. de l\'état constaté au démarrage d\'un incident', groupe: 'Supervision', unite: 'photos', defaut: 2 },
    { key: 'depotage.antiDoublonMinutes', label: 'Fenêtre anti-doublon entre deux dépotages du même site', groupe: 'Carburant - stock', unite: 'min', defaut: 120 },
    { key: 'appro.margeGePermanentJours', label: 'Marge de sécurité gasoil pour un site à GE permanent (réappro)', groupe: 'Carburant - stock', unite: 'jours', defaut: 2 },
    { key: 'energie.prixKwhFCFA', label: 'Prix du kWh retenu pour le bilan énergie', groupe: 'Supervision', unite: 'FCFA', defaut: 105 },
    { key: 'incident.minPhotosDeclaration', label: 'Photos min. à la déclaration d\'un incident depuis le mobile (0 = facultatif)', groupe: 'Supervision', unite: 'photos', defaut: 0 },
    // Point de départ du suivi préventif : une tâche JAMAIS enregistrée sur la
    // plateforme est réputée faite à cette date (l'historique papier d'avant
    // la mise en service n'est pas importé) - elle redevient due à date +
    // fréquence. 0 = comportement d'origine : jamais enregistrée = due tout de suite.
    { key: 'taches.dateReferenceJamaisFaites', label: 'Tâches jamais enregistrées réputées faites le (AAAAMMJJ, 0 = dues immédiatement)', groupe: 'Maintenance', unite: '', defaut: 0 },
    { key: 'ge.intervalleVidangeHeures', label: 'Intervalle vidange GE', groupe: 'Maintenance', unite: 'h', defaut: 250 },
    // Fenêtre d'entraînement amont/aval de la détection OSS : un aval tombé
    // jusqu'à N minutes AVANT sa racine est classé hérité (batteries inégales).
    { key: 'oss.fenetreEntrainementMin', label: 'Fenêtre entraînement amont/aval (OSS)', groupe: 'Supervision', unite: 'min', defaut: 60 },
    { key: 'oss.armementDelaiMin', label: 'Armement auto des détections (0 = désactivé, l\'adoption reste au NOC)', groupe: 'Supervision', unite: 'min', defaut: 0 },
    // Anti « faux vert » sur rebond de transmission régional (incident du
    // 04/09/2026). Ce délai ne s'applique PLUS à chaque rétablissement — il ne
    // se déclenche que si un PAQUET de sites se reconnaît reconnecté au même
    // passage, signature du rebond. Une reconnexion isolée clôture aussitôt.
    { key: 'oss.stabiliteRetablissementMin', label: 'Attente avant clôture lors d\'un rebond régional (0 = clôture immédiate)', groupe: 'Supervision', unite: 'min', defaut: 20 },
    { key: 'maintenance.maxRapportsPdf', label: 'Interventions maximum dans un recueil PDF sur deux dates (le rapport d\'un mois n\'a pas de plafond)', groupe: 'Maintenance', unite: 'interventions', defaut: 200 },
    { key: 'maintenance.verificationLocaleCloture', label: 'Exiger la vérification d\'identité (empreinte/visage/code) avant de clôturer une intervention (1 = oui)', groupe: 'Maintenance', unite: '0/1', defaut: 1 },
    // La liaison téléphone-compte ne se fait qu'au LOGIN, or la session mobile
    // dure 30 jours et le terrain se reconnecte rarement : un technicien qui met
    // l'application à jour sans se reconnecter n'est jamais lié. À 1, son
    // prochain renouvellement de jeton lui demande de se reconnecter - une fois -
    // et la liaison se fait. À n'activer qu'après avoir prévenu le terrain.
    { key: 'auth.reconnexionSiAppareilNonLie', label: 'Demander une reconnexion au technicien dont le téléphone n\'est pas encore lié (1 = oui) - prévenir le terrain avant', groupe: 'Maintenance', unite: '0/1', defaut: 0 },
    { key: 'maintenance.biometrieStricteCloture', label: 'Exiger une EMPREINTE ou un visage à la clôture, le code de l\'appareil ne suffisant pas (1 = oui)', groupe: 'Maintenance', unite: '0/1', defaut: 0 },
    { key: 'carburant.fraicheurStockJours', label: 'Au-delà de ce délai sans relevé ni livraison, le stock affiché est signalé comme périmé', groupe: 'Carburant', unite: 'jours', defaut: 30 },
    { key: 'incidents.lotPdfMax', label: 'Nombre maximum de rapports d\'incident dans une archive ZIP', groupe: 'Maintenance', unite: 'rapports', defaut: 100 },
    { key: 'rapport.tailleMaxPieceJointeMo', label: 'Au-delà de ce poids, le rapport mensuel part en LIEN au lieu d\'une pièce jointe', groupe: 'Maintenance', unite: 'Mo', defaut: 5 },
    { key: 'vignettes.maxParNuit', label: 'Vignettes préparées par nuit pour le rapport mensuel (0 = désactivé)', groupe: 'Maintenance', unite: 'photos', defaut: 400 },
    { key: 'vignettes.budgetMinutes', label: 'Temps maximum accordé chaque nuit à la préparation des vignettes', groupe: 'Maintenance', unite: 'min', defaut: 20 },
    { key: 'maintenance.photosParSiteRapport', label: 'Photos par site dans le rapport mensuel d\'activité (0 = aucune ; la page en affiche autant qu\'elle peut)', groupe: 'Maintenance', unite: 'photos', defaut: 8 },
    { key: 'coupures.importRapportActif', label: 'Autoriser l\'import du rapport de supervision NOC (0 = désactivé)', groupe: 'Supervision', unite: '0/1', defaut: 0 },
    { key: 'oss.delaiReclassementAvalMin', label: 'Attente avant qu\'un aval encore coupé cesse d\'être rattaché à son amont rétabli', groupe: 'Supervision', unite: 'min', defaut: 20 },
    { key: 'oss.rebondSeuilSites', label: 'Nombre de sites reconnectés au même passage qui fait suspecter un rebond', groupe: 'Supervision', unite: 'sites', defaut: 5 },
    // Filet de durée sur les coupures PARTIELLES : au-delà de N heures ouvertes
    // sans incident, la coupure est escaladée au terrain (incident MAJEUR +
    // notification). 0 = désactivé : l'escalade reste alors un geste NOC.
    { key: 'coupure.escaladePartielleHeures', label: 'Escalade auto d\'une coupure partielle (0 = désactivée)', groupe: 'Supervision', unite: 'h', defaut: 0 },
    // Durée minimale pour VALIDER a posteriori une détection auto déjà rétablie
    // (la faire entrer dans la disponibilité) — filtre les micro-battements OSS.
    { key: 'oss.dureeMinValidationCloturee', label: 'Durée min. pour valider une détection auto-clôturée (dispo)', groupe: 'Supervision', unite: 'min', defaut: 5 },
    // Récap journalier email (23h GMT) : 1 = actif, 0 = coupé.
    { key: 'recap.actif', label: 'Récap journalier email (23h, 1=actif 0=coupé)', groupe: 'Supervision', unite: '', defaut: 1 },
    // Interrupteur du planning automatique : 1 = les préventives contractuelles
    // sont générées le 1er du mois ; 0 = planification manuelle uniquement
    // (utile pendant une renégociation de contrats ou une reprise de données).
    { key: 'planning.autoActif', label: 'Planning préventif automatique (1 = actif, 0 = coupé)', groupe: 'Maintenance', unite: '0/1', defaut: 1 },
    // Plage des postes de gardiennage DE NUIT (heures GMT) : hors de cette
    // plage, une absence sur un site « nuit seulement » est normale et ne
    // pénalise pas la société dans le rapport gardiennage.
    { key: 'gardiennage.nuitDebutHeure', label: 'Début du poste de nuit (GMT)', groupe: 'Gardiennage', unite: 'h', defaut: 18 },
    { key: 'gardiennage.nuitFinHeure', label: 'Fin du poste de nuit (GMT)', groupe: 'Gardiennage', unite: 'h', defaut: 6 },
    // Carburant — stock
    { key: 'ge.seuilCritiqueLitres', label: 'Stock critique', groupe: 'Carburant - stock', unite: 'L', defaut: GE_PARAMS.seuilCritiqueLitres },
    { key: 'ge.seuilFaibleLitres', label: 'Stock faible', groupe: 'Carburant - stock', unite: 'L', defaut: GE_PARAMS.seuilFaibleLitres },
    // Le fond de cuve ne nourrit pas le groupe : hauteur moyenne constatée entre
    // 5 et 7 cm, sans standard par modèle - on retient le haut, côté prudent.
    { key: 'carburant.hauteurRobinetCm', label: 'Hauteur du robinet de sortie des cuves : le gasoil en dessous n\'est pas compté dans l\'autonomie', groupe: 'Carburant - stock', unite: 'cm', defaut: 7 },
    { key: 'ge.prixLitreFCFA', label: 'Prix du litre gasoil', groupe: 'Carburant - stock', unite: 'FCFA', defaut: GE_PARAMS.prixLitreFCFA },
    { key: 'carburant.seuilEcartLivraisonPct', label: 'Tolérance écart livraison', groupe: 'Carburant - stock', unite: '%', defaut: 5 },
    { key: 'carburant.seuilLivraisonMinPct', label: 'Livraison minimale (→ LIVRE)', groupe: 'Carburant - stock', unite: '%', defaut: 5 },
    { key: 'carburant.seuilAnomalieLitres', label: 'Plancher anti-bruit anomalie carburant', groupe: 'Carburant - stock', unite: 'L', defaut: 20 },
    { key: 'ge.heuresMoisSecours', label: 'Marche GE secours par défaut (repli sans données)', groupe: 'Carburant - stock', unite: 'h/mois', defaut: GE_PARAMS.heuresMoisSecours },
    { key: 'ge.facteurChargeSecours', label: 'Facteur de charge GE secours (repli)', groupe: 'Carburant - stock', unite: '', defaut: GE_PARAMS.facteurChargeSecours },
    // Carburant — manquants
    { key: 'manquant.delaiJours', label: 'Délai avant « en retard »', groupe: 'Carburant - manquants', unite: 'j', defaut: env.DELAI_MANQUANT_JOURS },
    { key: 'manquant.minLitres', label: 'Plancher anti-bruit', groupe: 'Carburant - manquants', unite: 'L', defaut: env.MANQUANT_MIN_LITRES },
    { key: 'manquant.critiqueLitres', label: 'Manquant site critique', groupe: 'Carburant - manquants', unite: 'L', defaut: env.MANQUANT_CRITIQUE_LITRES },
    { key: 'manquant.camionCritiqueLitres', label: 'Écart camion critique', groupe: 'Carburant - manquants', unite: 'L', defaut: env.MANQUANT_CAMION_CRITIQUE_LITRES },
    // Carburant — réapprovisionnement
    { key: 'appro.leadTimeJours', label: 'Délai d’approvisionnement', groupe: 'Carburant - réappro', unite: 'j', defaut: env.APPRO_LEAD_TIME_JOURS },
    { key: 'appro.securiteJours', label: 'Stock de sécurité', groupe: 'Carburant - réappro', unite: 'j', defaut: env.APPRO_STOCK_SECURITE_JOURS },
    { key: 'appro.margeUrgentJours', label: 'Durée de la priorité « Urgent » après le seuil critique', groupe: 'Carburant - réappro', unite: 'j', defaut: 5 },
    { key: 'appro.horizonJours', label: 'Horizon de planification', groupe: 'Carburant - réappro', unite: 'j', defaut: env.APPRO_HORIZON_JOURS },
    { key: 'appro.hauteurReserveCm', label: 'Réserve minimale : un site dont la cuve passe sous cette hauteur est à livrer, quelle que soit son autonomie (0 = désactivée)', groupe: 'Carburant - réappro', unite: 'cm', defaut: 10 },
    { key: 'appro.pasTourneeLitres', label: 'Pas des quantités par site dans les tournées suggérées (arrondi inférieur)', groupe: 'Carburant - réappro', unite: 'L', defaut: 1000 },
    { key: 'appro.camionCapaciteLitres', label: 'Capacité camion, si aucun camion actif de la flotte transport n’a de capacité renseignée', groupe: 'Carburant - réappro', unite: 'L', defaut: env.CAMION_CAPACITE_LITRES },
    { key: 'appro.sitesMaxParTournee', label: 'Nombre maximal de sites par tournée, compléments compris (0 = sans limite)', groupe: 'Carburant - réappro', unite: '', defaut: 19 },
    { key: 'appro.complementJours', label: 'Compléter les camions avec les sites proches à livrer dans les jours qui suivent l’horizon (0 = désactivé)', groupe: 'Carburant - réappro', unite: 'j', defaut: 14 },
    { key: 'appro.complementDetourKm', label: 'Détour maximal pour ajouter un site en complément (à vol d’oiseau)', groupe: 'Carburant - réappro', unite: 'km', defaut: 15 },
    // SLA prestataires (engagements contractuels + pénalités)
    { key: 'sla.delaiResolutionMaxH', label: 'Délai max de résolution incident', groupe: 'SLA prestataires', unite: 'h', defaut: 24 },
    { key: 'sla.tauxPreventifMinPct', label: 'Taux de préventif minimal', groupe: 'SLA prestataires', unite: '%', defaut: 95 },
    { key: 'sla.tolerancePreventifJours', label: 'Tolérance retard préventif', groupe: 'SLA prestataires', unite: 'j', defaut: 7 },
    { key: 'sla.penaliteResolutionFCFA', label: 'Pénalité par incident hors délai', groupe: 'SLA prestataires', unite: 'FCFA', defaut: 50000 },
    { key: 'sla.penalitePreventifFCFA', label: 'Pénalité par point de préventif manquant', groupe: 'SLA prestataires', unite: 'FCFA', defaut: 100000 },
    { key: 'sla.dispoPassiveMinPct', label: 'Disponibilité passive minimale (coupures énergie)', groupe: 'SLA prestataires', unite: '%', defaut: 99 },
    { key: 'sla.penaliteDispoDixiemeFCFA', label: 'Pénalité par dixième de point de dispo manquant', groupe: 'SLA prestataires', unite: 'FCFA', defaut: 50000 },
    { key: 'sla.penaliteInvalidationFCFA', label: 'Pénalité par maintenance invalidée (clôture contestée)', groupe: 'SLA prestataires', unite: 'FCFA', defaut: 100000 },
    // Notifications — situation périodique des dépassements (0 h d'intervalle = désactivée)
    { key: 'notifications.situationIntervalleH', label: 'Intervalle de la situation périodique', groupe: 'Notifications', unite: 'h', defaut: 3 },
    { key: 'notifications.situationSeuilH', label: 'Seuil de dépassement signalé', groupe: 'Notifications', unite: 'h', defaut: 1 },
    { key: 'sms.plafondJournalier', label: 'Plafond de SMS par jour (0 = illimité)', groupe: 'Notifications', unite: 'SMS', defaut: 200 },
    // SMS au technicien quand on lui affecte un incident ou une maintenance
    // (en plus de l'in-app et du push). 0 = couper ce canal.
    { key: 'sms.affectations', label: 'SMS au technicien affecté (incident/maintenance)', groupe: 'Notifications', unite: '0/1', defaut: 1 },
    // SMS « site rétabli » (fin d'alerte) : seuil anti-rebond — pas de SMS si
    // la coupure a duré moins de N minutes (site qui « clignote »). 0 = coupé.
    // FME (responsable d'une zone de maintenance) : 1 = il ne reçoit les alertes
    // incidents/coupures/actions que pour les sites de SA zone ; 0 = règle du
    // lot (tous les sites de sa société), comme avant les zones.
    { key: 'sms.perimetreZoneFme', label: 'SMS des FME limités aux sites de leur zone', groupe: 'Notifications', unite: '0/1', defaut: 1 },
    { key: 'sms.retabliMinMinutes', label: 'SMS site rétabli : durée min. de coupure (0 = désactivé)', groupe: 'Notifications', unite: 'min', defaut: 15 },
    // Site inaccessible (route coupée, crue…) : à partir de N jours dans le mois,
    // une tâche due et non réalisée est JUSTIFIÉE (ni retard ni pénalité).
    { key: 'maintenance.joursInaccessibiliteJustifiant', label: 'Jours d\'inaccessibilité dans le mois justifiant une tâche non faite', groupe: 'Maintenance', unite: 'jours', defaut: 7 },
    // Vraisemblance des saisies terrain (avertissements à confirmer, pas des blocages)
    { key: 'vraisemblance.margeCuvePct', label: 'Tolérance au-dessus de la capacité cuve', groupe: 'Vraisemblance saisies', unite: '%', defaut: 2 },
    { key: 'vraisemblance.maxHeuresGEParJour', label: 'Marche GE max par jour écoulé', groupe: 'Vraisemblance saisies', unite: 'h/j', defaut: 24 },
    { key: 'vraisemblance.maxKwhParJour', label: 'Consommation CEET max plausible', groupe: 'Vraisemblance saisies', unite: 'kWh/j', defaut: 1000 },
    { key: 'vraisemblance.margeStockLitres', label: 'Tolérance stock avant vs dernier niveau connu', groupe: 'Vraisemblance saisies', unite: 'L', defaut: 100 },
    // Empreinte carbone — facteurs d'émission (le solaire est à 0 par nature).
    { key: 'carbone.facteurGasoilKgCO2L', label: 'Facteur d’émission gasoil (combustion GE)', groupe: 'Empreinte carbone', unite: 'kgCO₂/L', defaut: CARBONE_DEFAULTS.gasoilKgCO2L },
    { key: 'carbone.facteurReseauKgCO2Kwh', label: 'Facteur d’émission réseau CEET', groupe: 'Empreinte carbone', unite: 'kgCO₂/kWh', defaut: CARBONE_DEFAULTS.reseauKgCO2Kwh },
  ];
}

/**
 * Référentiel des types de liaison de transmission (vocabulaire NOC).
 * Surchargeable sans redéploiement via la clé Json `topologie.typesLiaison`.
 */
export const TYPES_LIAISON_DEFAULTS = [
  { code: 'FIBER', libelle: 'Fibre optique', famille: 'FIBRE', constructeur: 'HUAWEI' },
  { code: 'TN', libelle: 'Fibre - OptiX TN', famille: 'FIBRE', constructeur: 'HUAWEI' },
  { code: 'ML', libelle: 'FH - Microwave Link', famille: 'FH', constructeur: 'ERICSSON' },
  { code: 'RTN', libelle: 'FH - RTN', famille: 'FH', constructeur: 'HUAWEI' },
];

/**
 * Date de référence des tâches préventives jamais enregistrées (AAAAMMJJ en
 * réglage, null si 0/invalide) : le point de départ du cycle de fréquence
 * quand la plateforme n'a pas l'historique d'avant sa mise en service.
 */
export function dateReferenceTaches(): Date | null {
  const v = getNum('taches.dateReferenceJamaisFaites', 0);
  if (!v) return null;
  const a = Math.floor(v / 10000), m = Math.floor((v % 10000) / 100), j = v % 100;
  if (a < 2000 || m < 1 || m > 12 || j < 1 || j > 31) return null;
  const d = new Date(Date.UTC(a, m - 1, j));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function typesLiaison(): typeof TYPES_LIAISON_DEFAULTS {
  const v = getRaw('topologie.typesLiaison');
  return Array.isArray(v) && v.length ? (v as typeof TYPES_LIAISON_DEFAULTS) : TYPES_LIAISON_DEFAULTS;
}

/** Facteurs d'émission par défaut (modifiables dans SystemSettings). */
export const CARBONE_DEFAULTS = {
  // Combustion d'un litre de gasoil ≈ 2,66 kgCO₂ (ordre de grandeur ADEME/DEFRA).
  gasoilKgCO2L: 2.66,
  // Réseau CEET (Togo) — mix à dominante thermique ; valeur indicative à ajuster.
  reseauKgCO2Kwh: 0.55,
};

/** Facteurs d'émission effectifs (défauts surchargés par SystemSettings). */
export function carboneFactors() {
  return {
    gasoilKgCO2L: getNum('carbone.facteurGasoilKgCO2L', CARBONE_DEFAULTS.gasoilKgCO2L),
    reseauKgCO2Kwh: getNum('carbone.facteurReseauKgCO2Kwh', CARBONE_DEFAULTS.reseauKgCO2Kwh),
  };
}

/** Valeurs effectives (défaut surchargé par la base) pour l'écran d'administration. */
export function effectiveSettings() {
  return settingsCatalog().map((s) => ({ ...s, valeur: getNum(s.key, s.defaut) }));
}
