import { Request, Response, NextFunction } from 'express';
import { L_TYPE_MAINTENANCE, L_STATUT_MAINTENANCE, L_CATEGORIE_EQUIPEMENT, libelle } from '../utils/libelles';
import { sitePerimetre, isRestreint, assertSiteInPerimetre, assertTechnicienAssignable, techniciensAssignables, contratMaintenancePerimetre } from '../utils/perimetre';
import { notificationService } from '../services/notifications.service';

/** Triple canal vers le technicien AFFECTÉ (jamais celui qui s'auto-assigne) :
 *  in-app + push FCM + SMS sur son numéro (gabarit éditable, interrupteur
 *  sms.affectations, plafond/GSM-7/journal hérités). Best-effort. */
function notifierAffectationMaintenance(technicienId: string | null | undefined, affectantId: string, m: { id: string; reference?: string | null; equipement: string; datePlanifiee: Date }, siteNom: string): void {
  if (!technicienId || technicienId === affectantId) return;
  const date = new Date(m.datePlanifiee).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  void notificationService.sendToUser(technicienId, {
    title: `🗓️ Maintenance assignée - ${siteNom}`,
    body: `${m.equipement} - planifiée le ${date}`,
    data: { maintenanceId: m.id, type: 'maintenance_assignee' },
  }).catch(() => { /* best-effort */ });
  void envoyerSmsUtilisateur(
    technicienId,
    rendreTemplate('sms.tpl.affectationMaintenance', {
      site: siteNom,
      reference: m.reference ?? m.id.slice(0, 8),
      equipement: m.equipement,
      date,
    }),
    'MAINTENANCE_AFFECTATION'
  );
}
import { ScopeMaintenance, SourceEnergie, Prisma } from '@prisma/client';
import { differenceInMinutes, startOfWeek, endOfWeek, startOfDay, endOfDay, parseISO } from 'date-fns';
import { prisma } from '../config/database';
import { env } from '../config/env';
import { AppError } from '../utils/AppError';
import { pick } from '../utils/pick';
import { dateBornee } from '../utils/dates';
import { sourcesForConfig } from '../utils/energy';
import { roleAPoser } from '../utils/coherenceEnergie';
import { paginate } from '../utils/paginator';
import { triListe } from '../utils/triListe';
import { configCuveDuSite, litresPourHauteur } from '../services/cuve.service';
import { CHECKLIST_SOLAIRE, RESULTATS_CHECKLIST } from '../utils/checklistSolaire';
import { auditLog } from '../services/audit.service';
import {
  generateMaintenancePdf, generateBonMouvementPdf,
  generateMaintenancesRecueilPdf, MaintenancePdfData, RecueilSynthese,
  PageSiteRapport, nombreFr,
} from '../services/pdf.service';
import { uploadBuffer, publicFileUrl, getObjectBuffer, signerCle } from '../services/storage.service';
import { sendTabular, EXPORT_MAX } from '../utils/exporter';
import { GE_PARAMS } from '../utils/calculator';
import { expectedGasoilGE, analyseGasoilCoherence } from '../utils/energy';
import { getNum } from '../services/settings.service';
import { dureeMinExigee } from '../services/tachesPreventives.service';
import { logger } from '../utils/logger';
import { envoyerEmail } from '../services/email.service';
import { photoAllegee } from '../services/vignettes.service';
import { logoClient } from '../services/logoClient.service';
import { calculerDuParSite, tachesCataloguePassif, tachesCatalogueSolaire } from '../services/conformiteTaches.service';
import { assertOnSite } from '../utils/geofence';
import { idempotencyKey, memeAuteur } from '../utils/idempotency';
import { notifierAction, envoyerSmsUtilisateur, rendreTemplate } from '../services/sms.service';
import { genererReference } from '../services/reference.service';
import { rapprocherPieces, PieceSaisie } from '../services/piecesRef.service';
import { verifierClotureEnergie, traceConfirmation, contexteSaisieSite, enregistrerAnomalies } from '../services/vraisemblance.service';
import { TASK_BY_KEY } from '../utils/tachesPreventives';
import { appAuMoins } from '../utils/versionApp';
import { deciderCloture } from '../utils/verificationCloture';
import { filtreZone } from '../utils/filtreZone';

const techInclude = { technicien: { select: { nom: true, prenom: true } } };

// Catégories d'équipement → nature de maintenance (passive = infra/énergie, active = télécom).
// AUTRE inclus côté passif (répartition exploitant 27/08 : ATS, TGBT,
// compteur CEET, atelier d'énergie, pylône/balisage sont du contrat passif) —
// le routage prestataire et la visibilité de l'équipe passive suivent.
const PASSIVE_CATS = ['GE', 'BATTERIE', 'CLIMATISEUR', 'CABLE', 'AUTRE'];
const ACTIVE_CATS = ['ANTENNE', 'RESEAU'];
// Contrat solaire : catégorie et équipe dédiées — jamais couvertes par
// LES_DEUX (qui ne fusionne que passive+active).
const SOLAIRE_CATS = ['SOLAIRE'];
const TARIF_CEET_FCFA = 105; // FCFA / kWh (indicatif)
const MIN_PHOTOS_PREVENTIVE = 6; // photos minimum pour clôturer une maintenance préventive
// Configurables via variables d'environnement (cf. config/env.ts).
// Seuils éditables en base (SystemSettings) avec repli sur l'environnement.
const seuilEcartGasoilPct = () => getNum('maintenance.seuilEcartGasoilPct', env.SEUIL_ECART_GASOIL_PCT);

// Tâches contractuelles où la clôture exige UNIQUEMENT les photos (≥6) — pas de
// relevé énergie : entretien pylône, contrôle de terre, désherbage, serrures,
// entretien climatiseur, extincteurs, dératisation.
const TACHES_SANS_RELEVE = new Set(['entretien_pylone', 'controle_terre', 'desherbage', 'serrures', 'clim', 'extincteurs', 'deratisation']);

/**
 * La clôture exige-t-elle les relevés énergie (selon la config du site) ?
 * - Tâche contractuelle préventive : oui, SAUF les tâches d'exclusion ci-dessus
 *   (où seules les photos comptent).
 * - Sinon (curatif / saisie manuelle sans clé) : oui pour toutes, SAUF le
 *   climatiseur.
 */
const requiresEnergieReleve = (m: { categorie: string; tachePreventiveKey: string | null; natureTravaux?: string | null }): boolean => {
  // Un travail de cycle de vie (pose/dépose/déplacement) n'exige pas de relevé énergie.
  if (m.natureTravaux && m.natureTravaux !== 'ENTRETIEN') return false;
  return m.tachePreventiveKey ? !TACHES_SANS_RELEVE.has(m.tachePreventiveKey) : m.categorie !== 'CLIMATISEUR';
};

/**
 * Applique le mouvement d'actif déclenché par la clôture d'un travail de cycle de vie,
 * DANS la transaction de clôture (atomique avec le passage à TERMINEE). Valide l'existence,
 * le type et l'état de l'actif avant de le déplacer ; lève une AppError sinon.
 * INSTALLATION/DEPLACEMENT → posé sur le site (destination, EN_SERVICE, GE re-numéroté) ;
 * DESINSTALLATION → détaché (au dépôt, EN_STOCK, numéro réinitialisé).
 */
async function applyMouvementActif(
  tx: Prisma.TransactionClient,
  m: { natureTravaux: string; actifType: string | null; actifId: string | null; siteId: string; siteSourceId: string | null }
) {
  if (m.natureTravaux === 'ENTRETIEN') return;
  if (!m.actifType || !m.actifId) throw new AppError('Actif manquant pour ce mouvement.', 422);
  const isGE = m.actifType === 'GE';

  // Charge l'actif et valide son type + son état réel (peut avoir changé depuis la planif.).
  const actif = isGE
    ? await tx.groupeElectrogene.findUnique({ where: { id: m.actifId } })
    : await tx.equipementActif.findUnique({ where: { id: m.actifId } });
  if (!actif) throw new AppError("L'actif ciblé est introuvable.", 404);
  if (!isGE && (actif as { categorie: string }).categorie !== m.actifType) {
    throw new AppError("Le type de l'actif ne correspond pas à l'intervention.", 422);
  }

  if (m.natureTravaux === 'DESINSTALLATION') {
    if (actif.siteId == null) throw new AppError('Cet actif est déjà au dépôt (rien à désinstaller).', 409);
    const data = { siteId: null, statutActif: 'EN_STOCK' as const, isActive: false };
    if (isGE) await tx.groupeElectrogene.update({ where: { id: m.actifId }, data: { ...data, numero: 0 } });
    else await tx.equipementActif.update({ where: { id: m.actifId }, data });
    return;
  }
  if (m.natureTravaux === 'INSTALLATION' && actif.siteId != null) {
    throw new AppError('Cet actif est déjà installé (utilisez un déplacement).', 409);
  }
  if (m.natureTravaux === 'DEPLACEMENT') {
    if (m.siteSourceId === m.siteId) throw new AppError("Le site d'origine et de destination sont identiques.", 422);
    if (actif.siteId == null) throw new AppError('Cet actif est au dépôt (utilisez une installation).', 409);
  }

  // INSTALLATION ou DEPLACEMENT → poser sur le site de destination (= siteId).
  if (isGE) {
    const agg = await tx.groupeElectrogene.aggregate({ where: { siteId: m.siteId }, _max: { numero: true } });
    const numero = (agg._max.numero ?? 0) + 1; // collision éventuelle → retry P2002 au niveau transaction
    // Le rôle d'un groupe est celui du site qui le reçoit, pas celui du site d'où
    // il vient : un permanent posé sur un site CEET y devient un secours.
    const dest = await tx.site.findUniqueOrThrow({ where: { id: m.siteId }, select: { powerConfig: true } });
    const statut = roleAPoser(dest.powerConfig);
    await tx.groupeElectrogene.update({ where: { id: m.actifId }, data: { siteId: m.siteId, numero, statut, statutActif: 'EN_SERVICE', isActive: true } });
  } else {
    await tx.equipementActif.update({ where: { id: m.actifId }, data: { siteId: m.siteId, statutActif: 'EN_SERVICE', isActive: true } });
  }
}

/** Sources d'énergie présentes selon la configuration du site. */

/**
 * Détermine le prestataire responsable d'une maintenance à partir du lot du site
 * et du périmètre (passive/active déduit de la catégorie). Renvoie null si non attribué.
 */
export async function resolvePrestataireId(siteId: string, categorie: string): Promise<string | null> {
  const site = await prisma.site.findUnique({ where: { id: siteId }, select: { lotId: true, lotSolaireId: true } });

  // Contrat SOLAIRE : découpage de lots DISTINCT — l'attribution vit sur le
  // lot solaire du site, jamais couverte par LES_DEUX (passive+active).
  if (SOLAIRE_CATS.includes(categorie)) {
    if (!site?.lotSolaireId) return null;
    const a = await prisma.lotAssignment.findFirst({ where: { lotId: site.lotSolaireId, scope: 'SOLAIRE' } });
    return a?.prestataireId ?? null;
  }

  if (!site?.lotId) return null;
  const scope = PASSIVE_CATS.includes(categorie)
    ? 'PASSIVE'
    : ACTIVE_CATS.includes(categorie)
      ? 'ACTIVE'
      : null;
  // Périmètre spécifique d'abord, puis "les deux". Le tri `scope: 'asc'` suit
  // l'ordre de DÉCLARATION de l'enum Postgres (PASSIVE < ACTIVE < LES_DEUX),
  // pas l'ordre alphabétique : le scope spécifique précède donc toujours
  // LES_DEUX. Même idiome que planning.service et slaCompliance.service.
  const scopes: ScopeMaintenance[] = scope
    ? [scope as ScopeMaintenance, 'LES_DEUX']
    : ['LES_DEUX'];

  const assignment = await prisma.lotAssignment.findFirst({
    where: { lotId: site.lotId, scope: { in: scopes } },
    orderBy: { scope: 'asc' },
  });
  return assignment?.prestataireId ?? null;
}

/** Résout le prestataire d'un site pour un périmètre donné (+ LES_DEUX en repli). */
async function resolvePrestataireIdByScope(siteId: string, scope: 'PASSIVE' | 'ACTIVE'): Promise<string | null> {
  const site = await prisma.site.findUnique({ where: { id: siteId }, select: { lotId: true } });
  if (!site?.lotId) return null;
  const assignment = await prisma.lotAssignment.findFirst({
    where: { lotId: site.lotId, scope: { in: [scope, 'LES_DEUX'] as ScopeMaintenance[] } },
    orderBy: { scope: 'asc' },
  });
  return assignment?.prestataireId ?? null;
}

/** Recherche texte de la liste, reprise par l'export. */
const filtreRecherche = (search: string) => [
  { reference: { contains: search, mode: 'insensitive' } },
  { equipement: { contains: search, mode: 'insensitive' } },
  { site: { nom: { contains: search, mode: 'insensitive' } } },
  { site: { code: { contains: search, mode: 'insensitive' } } },
];

export async function getMaintenances(req: Request, res: Response, next: NextFunction) {
  try {
    // Périmètre prestataire (la liste était le seul endpoint maintenance à ne
    // pas l'appliquer, alors que planning et export le faisaient déjà).
    const perimetreListe = await sitePerimetre(req.user!.id);
    const { type, statut, site_id, technicien_id, prestataire_id, categorie, date_debut, date_fin, search, zone_id, page = '1', limit = '20' } =
      req.query as Record<string, string>;

    const where: Record<string, unknown> = {};
    if (type) where.type = type;
    if (statut) where.statut = statut;
    if (categorie) where.categorie = categorie;
    if (site_id) where.siteId = site_id;
    if (zone_id) where.site = { ...(where.site as object ?? {}), ...filtreZone(zone_id) };
    if (technicien_id) where.technicienId = technicien_id;
    if (prestataire_id) where.prestataireId = prestataire_id;
    // Recherche texte : équipement, nom/code du site.
    if (search) where.OR = filtreRecherche(search);

    // Un technicien voit les activités de SON entreprise (prestataire) dans SON
    // périmètre (équipe passive → catégories passives, active → actives), PLUS
    // celles qui lui sont assignées (ex. planifiées par lui sur un site sans lot,
    // sinon elles disparaîtraient de sa liste).
    if (req.user!.role === 'TECHNICIEN') {
      const me = await prisma.user.findUnique({
        where: { id: req.user!.id },
        select: { prestataireId: true, equipe: true },
      });
      const scope: Record<string, unknown>[] = [{ technicienId: req.user!.id }];
      if (me?.prestataireId) {
        // MÊME règle de contrat que le compte prestataire de son entreprise :
        // les siennes, PLUS les non attribuées relevant de son contrat. La
        // branche exigeait `prestataireId = le sien`, si bien qu'une tâche
        // planifiée sur un site dont le lot ne porte pas d'attribution pour ce
        // périmètre (prestataireId resté NULL) était visible du prestataire
        // mais INVISIBLE de ses techniciens : le terrain ne voyait pas des
        // tâches pourtant dans son périmètre, sur ces sites-là seulement.
        const entreprise: Record<string, unknown> = {
          ...(await contratMaintenancePerimetre(req.user!.id)),
        };
        if (me.equipe) {
          entreprise.categorie = {
            in: me.equipe === 'ACTIVE' ? ACTIVE_CATS : me.equipe === 'SOLAIRE' ? SOLAIRE_CATS : PASSIVE_CATS,
          };
        }
        // Le périmètre par sites borne la branche ENTREPRISE seulement : la
        // branche « assigné à moi » doit y échapper (cf. filtre plus bas).
        if (isRestreint(perimetreListe)) entreprise.site = perimetreListe;
        scope.push(entreprise);
      }
      where.AND = [...((where.AND as unknown[]) ?? []), { OR: scope }];
    }
    Object.assign(where, filtrePeriodeMaintenance(req.query as Record<string, string>));

    // Le périmètre par sites ne s'applique PAS au technicien : sa branche
    // « entreprise » est déjà bornée par ses lots via prestataireId, et
    // l'appliquer en ET cachait une maintenance qui lui était EXPLICITEMENT
    // assignée hors de ces lots (destination d'un déplacement, site sans lot)
    // — contredisant la promesse du scope ci-dessus.
    if (isRestreint(perimetreListe) && req.user!.role !== 'TECHNICIEN') {
      where.site = { ...(where.site as object ?? {}), ...perimetreListe };
      // Cloisonnement par CONTRAT : sur un site partagé passif + solaire,
      // chacun ne voit que les maintenances de son contrat.
      where.AND = [...((where.AND as unknown[]) ?? []), await contratMaintenancePerimetre(req.user!.id)];
    }

    const include = {
      ...techInclude,
      // powerConfig, coordonnées et groupes : la LISTE est la base du cache
      // hors-ligne mobile. Sans eux, une clôture hors-ligne d'un site passif
      // partait SANS les relevés énergie (le formulaire ne savait pas qu'il en
      // fallait) → 422 à chaque rejeu → échec définitif silencieux.
      site: {
        select: {
          nom: true, code: true, region: true, powerConfig: true, latitude: true, longitude: true,
          groupes: {
            where: { isActive: true },
            orderBy: { numero: 'asc' as const },
            select: { id: true, numero: true, indexHeuresDerniereVidange: true },
          },
        },
      },
      prestataire: { select: { id: true, nom: true } },
      _count: { select: { photos: true } },
    };
    // Tri d'en-tête délégué (liste blanche) ; défaut : planification récente.
    const triExplicite = triListe(req.query, {
      reference: (s) => ({ reference: s }),
      site: (s) => ({ site: { nom: s } }),
      equipement: (s) => ({ equipement: s }),
      type: (s) => ({ type: s }),
      categorie: (s) => ({ categorie: s }),
      prestataire: (s) => ({ prestataire: { nom: s } }),
      statut: (s) => ({ statut: s }),
      technicien: (s) => ({ technicien: { nom: s } }),
      datePlanifiee: (s) => ({ datePlanifiee: s }),
      // Colonnes optionnelles (catalogue /config).
      region: (s) => ({ site: { region: s } }),
      dateDebut: (s) => ({ dateDebut: s }),
      dateFin: (s) => ({ dateFin: s }),
      dureeMinutes: (s) => ({ dureeMinutes: s }),
    }, { datePlanifiee: 'desc' });

    const { data, meta } = await paginate(
      prisma.maintenance,
      { where, orderBy: triExplicite ?? { datePlanifiee: 'desc' }, include },
      { page: parseInt(page), limit: parseInt(limit) }
    );

    // Les maintenances EN COURS / SUSPENDUES du technicien sont ÉPINGLÉES en
    // tête de première page : triée par date planifiée, une préventive démarrée
    // il y a longtemps sortait de la page — le verrou « une seule maintenance
    // en cours » la voyait, le technicien non (« j'ai une maintenance en cours
    // mais je ne vois rien »). Le cache hors-ligne mobile en profite aussi.
    let lignes = data as unknown[];
    if (req.user!.role === 'TECHNICIEN' && !statut && !search && !site_id && parseInt(page) === 1) {
      const miennes = await prisma.maintenance.findMany({
        where: { technicienId: req.user!.id, statut: { in: ['EN_COURS', 'SUSPENDUE'] } },
        orderBy: { dateDebut: 'desc' },
        include,
      });
      if (miennes.length) {
        const epinglees = new Set(miennes.map((m) => m.id));
        lignes = [...miennes, ...lignes.filter((m) => !epinglees.has((m as { id: string }).id))];
      }
    }

    // Le drapeau « relevés requis » n'existait que sur le détail : calculé ici
    // aussi pour que le cache hors-ligne (construit depuis la liste) le porte.
    const lignesAvecFlag = (lignes as Array<{ categorie: string; tachePreventiveKey: string | null; natureTravaux?: string | null }>)
      .map((m) => ({ ...m, requiresEnergieReleve: requiresEnergieReleve(m) }));

    res.json({ success: true, data: lignesAvecFlag, meta });
  } catch (err) { next(err); }
}

/**
 * L'APK sait-il vérifier l'identité localement avant de clôturer ?
 *
 * Il le dit par `X-App-Version` (« 1.8.0+47 »). Un en-tête absent ou une
 * version antérieure signifie « non » : on n'exige alors rien de lui. Sans
 * cette exemption, la règle aurait bloqué net tout le terrain resté sur un
 * ancien APK, sans qu'il ait le moindre moyen de s'y conformer.
 */
const BUILD_VERIF_LOCALE = 47;
function appSaitVerifierLocalement(req: Request): boolean {
  return appAuMoins(req, BUILD_VERIF_LOCALE);
}

/**
 * Emplacements de signature d'une maintenance (fiche ET PDF). Un emplacement
 * attendu mais vide sort avec url null (« Signature manquante ») — sauf pour
 * une curative AUTO-CRÉÉE à la résolution d'un incident : ses preuves vivent
 * sur l'incident, on les remonte étiquetées au lieu d'accuser à tort.
 */
function construireSignaturesMaintenance(m: {
  statut: string;
  signaturePath: string | null;
  nomAgentSecurite: string | null;
  signatureAgentSecuritePath: string | null;
  technicien: { nom: string; prenom: string } | null;
  incident?: {
    reference: string | null;
    signaturePath: string | null;
    nomAgentSecurite: string | null;
    signatureAgentSecuritePath: string | null;
    technicien: { nom: string; prenom: string } | null;
  } | null;
}): Array<{ label: string; nom: string | null; url: string | null }> {
  if (m.statut !== 'TERMINEE' && !m.signaturePath) return [];
  // Repli incident : aucune signature propre, mais l'incident lié en porte.
  const inc = m.incident;
  if (!m.signaturePath && !m.signatureAgentSecuritePath && inc?.signaturePath) {
    const suffixe = ` (incident ${inc.reference ?? 'lié'})`;
    return [
      {
        label: `Technicien${suffixe}`,
        nom: inc.technicien ? `${inc.technicien.prenom} ${inc.technicien.nom}` : (m.technicien ? `${m.technicien.prenom} ${m.technicien.nom}` : null),
        url: publicFileUrl(inc.signaturePath),
      },
      ...(inc.nomAgentSecurite || inc.signatureAgentSecuritePath
        ? [{
            label: `Agent de sécurité${suffixe}`,
            nom: inc.nomAgentSecurite ?? null,
            url: inc.signatureAgentSecuritePath ? publicFileUrl(inc.signatureAgentSecuritePath) : null,
          }]
        : []),
    ];
  }
  return [
    {
      label: 'Technicien',
      nom: m.technicien ? `${m.technicien.prenom} ${m.technicien.nom}` : null,
      url: m.signaturePath ? publicFileUrl(m.signaturePath) : null,
    },
    ...(m.nomAgentSecurite || m.signatureAgentSecuritePath
      ? [{
          label: 'Agent de sécurité',
          nom: m.nomAgentSecurite ?? null,
          url: m.signatureAgentSecuritePath ? publicFileUrl(m.signatureAgentSecuritePath) : null,
        }]
      : []),
  ];
}

export async function getMaintenanceById(req: Request, res: Response, next: NextFunction) {
  try {
    const maintenance = await prisma.maintenance.findUnique({
      where: { id: req.params.id },
      include: {
        site: { include: { groupes: { where: { isActive: true }, orderBy: { numero: 'asc' } } } },
        technicien: { select: { id: true, nom: true, prenom: true, telephone: true } },
        prestataire: { select: { id: true, nom: true, contactCommercial: true, contactTechnique: true } },
        pieces: true,
        photos: true,
        checklist: { orderBy: { cle: 'asc' } },
        releves: { include: { groupe: { select: { numero: true } } }, orderBy: { source: 'asc' } },
        incident: {
          select: {
            id: true, type: true, severite: true, reference: true,
            // Preuves de la clôture terrain : une curative AUTO-CRÉÉE à la
            // résolution d'un incident naît TERMINEE sans photos ni signatures
            // propres — les preuves exigées vivent sur l'incident. La fiche
            // (et le PDF) les remontent, étiquetées, au lieu d'afficher à tort
            // « Signature manquante » et zéro photo.
            signaturePath: true, nomAgentSecurite: true, signatureAgentSecuritePath: true,
            technicien: { select: { nom: true, prenom: true } },
          },
        },
      },
    });
    if (!maintenance) throw new AppError('Maintenance introuvable', 404);
    await assertSiteInPerimetre(req.user!.id, maintenance.siteId);
    // Cloisonnement par contrat : même réponse qu'un id inexistant (pas
    // d'énumération). Le technicien ASSIGNÉ passe toujours (déplacements,
    // sites hors lots - promesse de sa liste).
    if (maintenance.technicienId !== req.user!.id) {
      const contrat = await contratMaintenancePerimetre(req.user!.id);
      if (isRestreint(contrat)) {
        const ok = await prisma.maintenance.findFirst({ where: { id: maintenance.id, ...contrat }, select: { id: true } });
        if (!ok) throw new AppError('Maintenance introuvable', 404);
      }
    }
    // Nom lisible de l'invalidateur (la fiche affiche qui conteste, pas un id).
    const invalideeParNom = maintenance.invalideePar
      ? await prisma.user.findUnique({ where: { id: maintenance.invalideePar }, select: { nom: true, prenom: true } })
          .then((u) => (u ? `${u.prenom ?? ''} ${u.nom}`.trim() : null))
      : null;

    // Photos de l'incident lié, servies en repli quand la maintenance n'en a
    // aucune en propre (cas de la curative auto-créée).
    const photosIncident = maintenance.incident && maintenance.photos.length === 0
      ? await prisma.photo.findMany({ where: { entityType: 'incident', entityId: maintenance.incident.id } })
      : [];
    // URL des photos recalculée depuis la clé MinIO (jamais figée en base) :
    // robuste si l'IP/domaine (APP_URL) change après l'upload.
    const data = {
      ...maintenance,
      invalideeParNom,
      // Indique au client si la clôture exige les relevés énergie (selon la tâche).
      requiresEnergieReleve: requiresEnergieReleve(maintenance),
      // Dernières valeurs connues du site : repères affichés sous les champs de
      // saisie mobile + pré-contrôle de vraisemblance avant mise en file hors-ligne.
      contexteSaisie: await contexteSaisieSite(maintenance.siteId, (maintenance.site.groupes ?? []).map((g) => g.id)),
      // Checklist contractuelle attendue à la clôture (référentiel serveur) :
      // le mobile dessine son formulaire depuis cette liste — une évolution du
      // PV ne demande pas de nouvelle version d'application.
      checklistAttendue: maintenance.tachePreventiveKey
        ? (CHECKLIST_SOLAIRE[maintenance.tachePreventiveKey] ?? null)
        : null,
      photos: (maintenance.photos.length ? maintenance.photos : photosIncident).map((p) => ({
        ...p,
        url: p.minioKey ? publicFileUrl(p.minioKey) : p.url,
        ...(maintenance.photos.length === 0 ? { origine: `Incident ${maintenance.incident?.reference ?? ''}`.trim() } : {}),
      })),
      // Signatures visibles sur la fiche (même logique que le PDF) : un
      // emplacement attendu mais non signé sort avec url null — le web
      // l'affiche « Signature manquante » au lieu de le cacher. Uniquement
      // une fois l'intervention TERMINÉE (avant, tout serait « manquant »).
      signatures: construireSignaturesMaintenance(maintenance),
    };
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function createMaintenance(req: Request, res: Response, next: NextFunction) {
  try {
    // Liste blanche stricte : statut/dateFin/dureeMinutes/reference… sont fixés
    // par le workflow, jamais par le client (anti mass-assignment).
    // Pièces assainies + rapprochées au catalogue (la saisie libre du mobile
    // reste acceptée telle quelle - compatibilité APK).
    const pieces = Array.isArray(req.body?.pieces)
      ? await rapprocherPieces(req.body.pieces as PieceSaisie[])
      : undefined;
    const data = pick<Prisma.MaintenanceUncheckedCreateInput>(req.body, [
      'siteId', 'type', 'categorie', 'equipement', 'description', 'datePlanifiee',
      'tachePreventiveKey', 'natureTravaux', 'actifType', 'actifId', 'siteSourceId', 'technicienId',
    ]);
    // Équipement STRUCTURÉ (référentiel éditable) : le code résout la
    // catégorie contractuelle et le libellé — la « précision » libre s'y
    // ajoute. L'ancien chemin (categorie+equipement libres) reste accepté
    // (planning, anciens clients).
    const equipementCode = (req.body as { equipementCode?: string }).equipementCode;
    if (equipementCode) {
      const ref = await prisma.equipementRef.findUnique({ where: { code: String(equipementCode).toUpperCase() } });
      if (!ref || !ref.actif) throw new AppError('Équipement inconnu ou désactivé.', 422);
      const precision = (req.body as { precision?: string }).precision;
      data.categorie = ref.categorie;
      data.equipement = `${ref.libelle}${precision?.trim() ? ` - ${String(precision).trim().slice(0, 80)}` : ''}`;
      data.equipementCode = ref.code;
    }
    // Borne de sécurité : `equipement` est un VarChar(100) et sa valeur vient
    // du client (libellé de tâche, référentiel équipement + précision libre).
    if (typeof data.equipement === 'string') data.equipement = data.equipement.slice(0, 100);
    if (!data.siteId || !data.type || !data.categorie || !data.equipement || !data.datePlanifiee) {
      throw new AppError('Site, type, catégorie, équipement et date planifiée sont requis.', 400);
    }
    // Périmètre : destination ET origine du mouvement d'actif — sans quoi une
    // intervention était imputable au prestataire d'un lot concurrent.
    await assertSiteInPerimetre(req.user!.id, String(data.siteId));
    if (data.siteSourceId) await assertSiteInPerimetre(req.user!.id, String(data.siteSourceId));
    // Le technicien affecté doit couvrir le site (interne ou prestataire du
    // lot) - jusqu'ici seul le créateur était vérifié, pas l'affecté.
    if (data.technicienId) await assertTechnicienAssignable(req.user!.id, String(data.technicienId), String(data.siteId));
    // Idempotence (rejeu de la file offline mobile) : la clé stable devient l'id.
    const clientUuid = idempotencyKey(req);
    if (clientUuid) {
      const deja = memeAuteur(await prisma.maintenance.findUnique({ where: { id: clientUuid } }), req.user!.id);
      if (deja) return res.status(200).json({ success: true, data: deja, idempotent: true });
    }
    // La date planifiée ne peut pas être dans le passé (tolérance 60s).
    const dp = new Date(data.datePlanifiee);
    if (Number.isNaN(dp.getTime())) throw new AppError('Date planifiée invalide.', 422);
    if (dp.getTime() < Date.now() - 60_000) {
      throw new AppError('La date planifiée doit être postérieure ou égale à maintenant.', 422);
    }
    // Travail de cycle de vie : actif cible requis, existant, du bon type et dans l'état attendu.
    const nature = data.natureTravaux ?? 'ENTRETIEN';
    if (nature !== 'ENTRETIEN') {
      if (!data.actifType || !data.actifId) throw new AppError('Ce travail doit cibler un actif (type + identifiant).', 422);
      if (nature === 'DEPLACEMENT') {
        if (!data.siteSourceId) throw new AppError("Un déplacement doit préciser le site d'origine.", 422);
        if (data.siteSourceId === data.siteId) throw new AppError("Le site d'origine et de destination sont identiques.", 422);
      }
      const isGE = data.actifType === 'GE';
      const actif = isGE
        ? await prisma.groupeElectrogene.findUnique({ where: { id: data.actifId } })
        : await prisma.equipementActif.findUnique({ where: { id: data.actifId } });
      if (!actif) throw new AppError("L'actif ciblé est introuvable.", 404);
      if (!isGE && (actif as { categorie: string }).categorie !== data.actifType) {
        throw new AppError("Le type de l'actif ne correspond pas à l'intervention.", 422);
      }
      if (nature === 'INSTALLATION' && actif.siteId != null) throw new AppError('Cet actif est déjà installé (utilisez un déplacement).', 409);
      if ((nature === 'DESINSTALLATION' || nature === 'DEPLACEMENT') && actif.siteId == null) {
        throw new AppError('Cet actif est au dépôt (utilisez une installation).', 409);
      }
      // Anti double-booking : pas de second mouvement ouvert sur le même actif.
      const open = await prisma.maintenance.findFirst({
        where: { actifId: data.actifId, natureTravaux: { not: 'ENTRETIEN' }, statut: { in: ['PLANIFIEE', 'EN_COURS', 'SUSPENDUE'] } },
      });
      if (open) throw new AppError('Un mouvement est déjà planifié ou en cours pour cet actif.', 409);
    } else if (data.actifId) {
      // Curative/entretien RATTACHÉ à un GE précis (pour la fiabilité par marque) :
      // pas un mouvement, mais on valide que le GE existe et est bien sur le site.
      if (data.actifType !== 'GE') throw new AppError('Seul un GE peut être rattaché à une intervention d’entretien.', 422);
      const ge = await prisma.groupeElectrogene.findUnique({ where: { id: data.actifId } });
      if (!ge) throw new AppError('Le GE ciblé est introuvable.', 404);
      if (ge.siteId !== data.siteId) throw new AppError('Le GE ciblé n’appartient pas à ce site.', 422);
    }
    // Détermine automatiquement le prestataire responsable (site → lot → attribution).
    // Une tâche CONTRACTUELLE se résout sur son périmètre, pas sur la catégorie
    // saisie : beaucoup portent « AUTRE » (pylône, terre, désherbage…) qui ne
    // désigne aucun scope. Mais « toujours passive » a cessé d'être vrai à
    // l'arrivée du CONTRAT SOLAIRE : ses trois visites ont une clé contractuelle
    // et tombaient donc sur le prestataire PASSIF, alors qu'elles relèvent d'un
    // découpage de lots distinct (site.lotSolaireId). C'est le CATALOGUE qui
    // fait foi sur le contrat dont relève une clé, jamais la catégorie reçue.
    const tacheContrat = data.tachePreventiveKey
      ? TASK_BY_KEY[data.tachePreventiveKey as string]
      : undefined;
    const prestataireId = data.tachePreventiveKey
      ? (tacheContrat?.categorie === 'SOLAIRE'
          ? await resolvePrestataireId(data.siteId, 'SOLAIRE')
          : await resolvePrestataireIdByScope(data.siteId, 'PASSIVE'))
      : await resolvePrestataireId(data.siteId, data.categorie);
    // Référence générée DANS la transaction du create : si le create échoue
    // (P2002…), l'incrément du compteur est annulé — pas de trou de numérotation.
    const datePlanifiee = new Date(data.datePlanifiee as string | Date);
    const maintenance = await prisma.$transaction(async (tx) => {
      const reference = await genererReference(tx, 'MNT', datePlanifiee);
      return tx.maintenance.create({
        data: {
          ...(clientUuid ? { id: clientUuid } : {}),
          ...(data as Prisma.MaintenanceUncheckedCreateInput),
          reference,
          datePlanifiee,
          technicienId: data.technicienId ?? req.user!.id,
          prestataireId,
          ...(pieces?.length ? { pieces: { create: pieces } } : {}),
        },
        include: { pieces: true, prestataire: { select: { id: true, nom: true } } },
      });
    });
    await auditLog(req.user!.id, 'CREATE', 'maintenances', maintenance.id, data, req);
    {
      const siteN = await prisma.site.findUnique({ where: { id: String(data.siteId) }, select: { nom: true } });
      notifierAffectationMaintenance(maintenance.technicienId, req.user!.id, maintenance, siteN?.nom ?? 'site');
    }
    res.status(201).json({ success: true, data: maintenance });
  } catch (err) { next(err); }
}

/** Techniciens affectables pour un site donné (planification) - même liste
 *  que l'assignation d'incident : ce qui est proposé est ce qui est permis. */
export async function getTechniciensAssignablesSite(req: Request, res: Response, next: NextFunction) {
  try {
    const siteId = String(req.query.site_id ?? '');
    if (!siteId) throw new AppError('Site requis.', 400);
    await assertSiteInPerimetre(req.user!.id, siteId);
    res.json({ success: true, data: await techniciensAssignables(req.user!.id, siteId) });
  } catch (err) { next(err); }
}

export async function updateMaintenance(req: Request, res: Response, next: NextFunction) {
  try {
    const existing = await prisma.maintenance.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError('Maintenance introuvable', 404);
    await assertSiteInPerimetre(req.user!.id, existing.siteId);

    // Liste blanche : la clôture/démarrage/mouvement passent par leurs endpoints
    // dédiés (avec geofence, photos, transaction). Ce PUT ne modifie QUE les
    // méta de planification — jamais statut/dateDebut/dateFin/dureeMinutes/actif*.
    const data = pick<Prisma.MaintenanceUncheckedUpdateInput>(req.body, [
      'equipement', 'categorie', 'description', 'observations',
      'datePlanifiee', 'technicienId', 'tachePreventiveKey',
    ]);
    // La réattribution du prestataire pilote directement conformité et SLA :
    // réservée aux internes MANAGER/ADMIN, jamais à un superviseur prestataire.
    if (req.body?.prestataireId !== undefined && ['MANAGER', 'ADMIN'].includes(req.user!.role)) {
      (data as Record<string, unknown>).prestataireId = req.body.prestataireId || null;
    }
    if (data.datePlanifiee) data.datePlanifiee = new Date(data.datePlanifiee as string);
    // Réaffectation : mêmes règles qu'à la création (couverture du site).
    if (data.technicienId) await assertTechnicienAssignable(req.user!.id, String(data.technicienId), existing.siteId);
    if (Object.keys(data).length === 0) throw new AppError('Aucun champ modifiable fourni.', 400);

    const updated = await prisma.maintenance.update({ where: { id: req.params.id }, data });
    await auditLog(req.user!.id, 'UPDATE', 'maintenances', existing.id, data, req);
    // Réaffectation à un AUTRE technicien → il est prévenu (in-app + push).
    if (data.technicienId && data.technicienId !== existing.technicienId) {
      const siteN = await prisma.site.findUnique({ where: { id: existing.siteId }, select: { nom: true } });
      notifierAffectationMaintenance(String(data.technicienId), req.user!.id, updated, siteN?.nom ?? 'site');
    }
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

export async function deleteMaintenance(req: Request, res: Response, next: NextFunction) {
  try {
    const existing = await prisma.maintenance.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError('Maintenance introuvable', 404);
    // Seuls les plannings NON exécutés sont supprimables (préserve l'historique
    // : une maintenance démarrée ou clôturée porte relevés, photos, signatures).
    if (existing.statut !== 'PLANIFIEE') {
      throw new AppError('Seule une maintenance encore planifiée (non démarrée) peut être supprimée.', 409);
    }
    await prisma.maintenance.delete({ where: { id: req.params.id } });
    await auditLog(req.user!.id, 'DELETE', 'maintenances', existing.id, {}, req);
    res.json({ success: true, message: 'Maintenance planifiée supprimée' });
  } catch (err) { next(err); }
}

/** Démarre une maintenance (passage EN_COURS + horodatage). */
/**
 * Un TECHNICIEN ne peut agir (démarrer/suspendre/reprendre/clôturer) que sur une
 * maintenance qui lui est assignée (ou non encore assignée). Les rôles
 * SUPERVISEUR et au-dessus ne sont pas restreints.
 */
function assertPeutAgir(req: Request, m: { technicienId: string | null }) {
  if (req.user!.role !== 'TECHNICIEN') return;
  if (m.technicienId && m.technicienId !== req.user!.id) {
    throw new AppError('Cette intervention est assignée à un autre technicien.', 403);
  }
}

/**
 * Photos d'intervention hors clôture — typiquement l'état des lieux AVANT
 * travaux, pris juste après le démarrage. La maintenance doit être en cours
 * (ou suspendue) ; les photos de clôture restent gérées par /close (phase APRES).
 */
export async function addMaintenancePhotos(req: Request, res: Response, next: NextFunction) {
  try {
    const { photos, phase } = req.body as { photos?: Array<{ url?: string; key?: string }>; phase?: string };
    const phaseOk = phase === 'AVANT' || phase === 'APRES' ? phase : 'AVANT';
    if (!Array.isArray(photos) || photos.length === 0) throw new AppError('Aucune photo fournie', 400);
    if (photos.length > 20) throw new AppError('Trop de photos en une fois (20 max)', 400);

    const m = await prisma.maintenance.findUnique({
      where: { id: req.params.id },
      select: { id: true, statut: true, siteId: true, technicienId: true },
    });
    if (!m) throw new AppError('Maintenance introuvable', 404);
    if (!['EN_COURS', 'SUSPENDUE'].includes(m.statut)) {
      throw new AppError('Les photos d’intervention s’ajoutent sur une maintenance en cours', 400);
    }
    // Preuve terrain : seul l'intervenant assigné, et dans son périmètre, peut
    // verser des photos (sinon : dossier d'un tiers pollué, ou clôture
    // préventive débloquée artificiellement en atteignant le quota de 6).
    assertPeutAgir(req, m);
    await assertSiteInPerimetre(req.user!.id, m.siteId);

    const rows = photos
      .filter((p) => p && p.url && p.key)
      .map((p) => ({ entityType: 'maintenance', entityId: m.id, url: p.url!, minioKey: p.key!, phase: phaseOk }));
    if (!rows.length) throw new AppError('Photos invalides', 400);
    await prisma.photo.createMany({ data: rows });

    await auditLog(req.user!.id, 'UPDATE', 'maintenance', m.id, { photosAjoutees: rows.length, phase: phaseOk }, req);
    res.status(201).json({ success: true, data: { ajoutees: rows.length, phase: phaseOk } });
  } catch (err) { next(err); }
}

export async function startMaintenance(req: Request, res: Response, next: NextFunction) {
  try {
    const { latitude, longitude } = req.body;
    const existing = await prisma.maintenance.findUnique({
      where: { id: req.params.id },
      include: { site: { select: { latitude: true, longitude: true, code: true, nom: true } } },
    });
    if (!existing) throw new AppError('Maintenance introuvable', 404);
    assertPeutAgir(req, existing);
    if (existing.statut === 'TERMINEE') throw new AppError('Maintenance déjà terminée', 409);

    // Une personne ne peut avoir qu'UNE seule maintenance en cours.
    const technicienId = existing.technicienId ?? req.user!.id;
    const dejaEnCours = await prisma.maintenance.findFirst({
      where: { statut: 'EN_COURS', technicienId, id: { not: existing.id } },
      select: { id: true, reference: true, equipement: true, site: { select: { nom: true, code: true } } },
    });
    if (dejaEnCours) {
      // Nommer la maintenance bloquante : sans référence ni site, le technicien
      // ne sait pas quoi clôturer (elle est désormais épinglée en tête de liste).
      const quoi = [dejaEnCours.reference, dejaEnCours.site?.nom ?? dejaEnCours.site?.code, dejaEnCours.equipement]
        .filter(Boolean).join(' · ');
      throw new AppError(
        `Vous avez déjà une maintenance en cours${quoi ? ` : ${quoi}` : ''}. Clôturez-la avant d'en démarrer une autre (elle apparaît en tête de votre liste Maintenances).`,
        409
      );
    }

    // Tout ticket doit être DÉMARRÉ sur le site. Pour un DÉPLACEMENT, la dépose se
    // fait sur le site SOURCE → on vérifie la présence là-bas (la pose/clôture, elle,
    // est vérifiée sur la destination).
    let startSite = existing.site;
    if (existing.natureTravaux === 'DEPLACEMENT' && existing.siteSourceId) {
      startSite = await prisma.site.findUnique({
        where: { id: existing.siteSourceId },
        select: { latitude: true, longitude: true, code: true, nom: true },
      }) ?? existing.site;
    }
    assertOnSite(startSite, latitude, longitude, 'le démarrage');

    // Idempotent : un rejeu de la file offline ne doit PAS réécrire dateDebut
    // (le chrono d'intervention repartait de zéro et la clôture était refusée).
    if (existing.statut === 'EN_COURS' && existing.dateDebut) {
      return res.json({ success: true, data: existing, idempotent: true });
    }

    // Horodatage TERRAIN (borné) plutôt que l'heure de rejeu : une maintenance
    // démarrée hors couverture et synchronisée plus tard était datée du rejeu,
    // ce qui rendait sa clôture impossible (durée minimale jamais atteinte).
    const debutReel = dateBornee((req.body as { dateDebut?: unknown }).dateDebut);

    const updated = await prisma.maintenance.update({
      where: { id: req.params.id },
      data: {
        statut: 'EN_COURS',
        dateDebut: debutReel,
        technicienId: existing.technicienId ?? req.user!.id,
        latitudeDebut: latitude ?? undefined,
        longitudeDebut: longitude ?? undefined,
      },
    });
    void notifierAction({
      domaine: 'MAINTENANCE', evenement: 'DEMARRAGE', siteNom: existing.site.nom ?? existing.site.code, siteId: existing.siteId,
      technicienId,
      detail: `${existing.type === 'PREVENTIVE' ? 'préventive' : 'curative'}${existing.reference ? ` (${existing.reference})` : ''}`,
    });
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

/**
 * Suspend une maintenance EN COURS (urgence sur un autre site) : motif
 * obligatoire, le verrou « une seule maintenance en cours » est libéré. Le
 * temps suspendu sera décompté de la durée travaillée à la clôture.
 */
export async function suspendMaintenance(req: Request, res: Response, next: NextFunction) {
  try {
    const { motif } = req.body as { motif?: string };
    if (!motif || motif.trim().length < 5) {
      throw new AppError('Un motif de suspension est requis (5 caractères minimum).', 422);
    }
    const existing = await prisma.maintenance.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError('Maintenance introuvable', 404);
    assertPeutAgir(req, existing);
    if (existing.statut === 'SUSPENDUE') {
      return res.json({ success: true, data: existing, idempotent: true }); // rejeu outbox
    }
    // Update CONDITIONNEL (statut EN_COURS) : atomique. Une clôture concurrente
    // qui aurait déjà commité TERMINEE fait matcher 0 ligne → pas de retour en
    // arrière possible (fini la course close × suspend qui « ressuscitait » une
    // maintenance terminée).
    const res1 = await prisma.maintenance.updateMany({
      where: { id: req.params.id, statut: 'EN_COURS' },
      data: { statut: 'SUSPENDUE', dateSuspension: new Date(), motifSuspension: motif.trim().slice(0, 200) },
    });
    if (res1.count === 0) {
      const fresh = await prisma.maintenance.findUnique({ where: { id: req.params.id } });
      if (fresh?.statut === 'SUSPENDUE') return res.json({ success: true, data: fresh, idempotent: true });
      throw new AppError(`Seule une maintenance en cours peut être suspendue (statut actuel : ${libelle(L_STATUT_MAINTENANCE, fresh?.statut)}).`, 409);
    }
    const updated = await prisma.maintenance.findUnique({ where: { id: req.params.id } });
    await auditLog(req.user!.id, 'UPDATE', 'maintenances', existing.id, { action: 'suspension', motif: motif.trim() }, req);
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

/**
 * Reprend une maintenance SUSPENDUE : présence sur site vérifiée (GPS, comme un
 * démarrage), temps de pause accumulé, retour EN_COURS. Impossible si le
 * technicien a une autre maintenance en cours.
 */
export async function resumeMaintenance(req: Request, res: Response, next: NextFunction) {
  try {
    const { latitude, longitude } = req.body;
    const existing = await prisma.maintenance.findUnique({
      where: { id: req.params.id },
      include: { site: { select: { latitude: true, longitude: true, code: true, nom: true } } },
    });
    if (!existing) throw new AppError('Maintenance introuvable', 404);
    assertPeutAgir(req, existing);
    if (existing.statut === 'EN_COURS') {
      return res.json({ success: true, data: existing, idempotent: true }); // rejeu outbox
    }
    if (existing.statut !== 'SUSPENDUE') {
      throw new AppError(`Seule une maintenance suspendue peut être reprise (statut actuel : ${libelle(L_STATUT_MAINTENANCE, existing.statut)}).`, 409);
    }

    const technicienId = existing.technicienId ?? req.user!.id;
    const dejaEnCours = await prisma.maintenance.findFirst({
      where: { statut: 'EN_COURS', technicienId, id: { not: existing.id } },
      select: { id: true, reference: true },
    });
    if (dejaEnCours) {
      throw new AppError(`Vous avez déjà une maintenance en cours${dejaEnCours.reference ? ` (${dejaEnCours.reference})` : ''}. Clôturez-la avant de reprendre celle-ci.`, 409);
    }

    // La reprise se fait SUR le site (même exigence qu'un démarrage).
    let startSite = existing.site;
    if (existing.natureTravaux === 'DEPLACEMENT' && existing.siteSourceId) {
      startSite = await prisma.site.findUnique({
        where: { id: existing.siteSourceId },
        select: { latitude: true, longitude: true, code: true, nom: true },
      }) ?? existing.site;
    }
    assertOnSite(startSite, latitude, longitude, 'la reprise');

    const pauseMin = existing.dateSuspension
      ? Math.max(0, differenceInMinutes(new Date(), existing.dateSuspension))
      : 0;
    // Update CONDITIONNEL (statut SUSPENDUE + même dateSuspension) : atomique et
    // idempotent — un rejeu de la même reprise (dateSuspension déjà à null) ne
    // repasse pas EN_COURS ni ne re-cumule la pause.
    const res2 = await prisma.maintenance.updateMany({
      where: { id: req.params.id, statut: 'SUSPENDUE', dateSuspension: existing.dateSuspension },
      data: {
        statut: 'EN_COURS',
        dateSuspension: null,
        dureeSuspendueMinutes: existing.dureeSuspendueMinutes + pauseMin,
      },
    });
    if (res2.count === 0) {
      const fresh = await prisma.maintenance.findUnique({ where: { id: req.params.id } });
      if (fresh?.statut === 'EN_COURS') return res.json({ success: true, data: fresh, idempotent: true });
      throw new AppError(`Seule une maintenance suspendue peut être reprise (statut actuel : ${libelle(L_STATUT_MAINTENANCE, fresh?.statut)}).`, 409);
    }
    const updated = await prisma.maintenance.findUnique({ where: { id: req.params.id } });
    await auditLog(req.user!.id, 'UPDATE', 'maintenances', existing.id, { action: 'reprise', pauseMinutes: pauseMin }, req);
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

/**
 * INVALIDATION d'une maintenance clôturée (manager/admin) : la fiche reste
 * TERMINEE - on ne réécrit pas l'histoire, on la CONTESTE (travail non fait,
 * preuves incohérentes...). Effets : non conforme dans les rapports quel que
 * soit son contenu, badge sur la fiche, notification au technicien, et
 * optionnellement une nouvelle maintenance PLANIFIEE (le travail reste dû).
 * Réversible par « rétablir ». Les deux gestes sont audités.
 */
export async function invaliderMaintenance(req: Request, res: Response, next: NextFunction) {
  try {
    const { motif, replanifier } = req.body as { motif?: string; replanifier?: boolean };
    if (!motif || !String(motif).trim()) {
      throw new AppError("Le motif d'invalidation est obligatoire - il fonde la contestation en cas de litige.", 400);
    }
    const m = await prisma.maintenance.findUnique({
      where: { id: req.params.id },
      select: {
        id: true, reference: true, statut: true, invalideeLe: true, siteId: true,
        type: true, categorie: true, equipement: true, equipementCode: true,
        technicienId: true, prestataireId: true, tachePreventiveKey: true,
        site: { select: { nom: true } },
      },
    });
    if (!m) throw new AppError('Maintenance introuvable', 404);
    if (m.statut !== 'TERMINEE') throw new AppError('Seule une maintenance clôturée peut être invalidée.', 400);
    if (m.invalideeLe) throw new AppError('Cette maintenance est déjà invalidée.', 400);

    // Invalidation ET reprise dans UNE transaction : un échec de la création
    // de la reprise (collision de référence...) ne doit pas laisser une fiche
    // invalidée sans audit, sans notification et sans reprise planifiée.
    const { updated, nouvelle } = await prisma.$transaction(async (tx) => {
      const upd = await tx.maintenance.update({
        where: { id: m.id },
        data: { invalideePar: req.user!.id, invalideeLe: new Date(), motifInvalidation: String(motif).trim().slice(0, 300) },
      });
      let rep: { id: string; reference: string | null } | null = null;
      if (replanifier === true) {
        rep = await tx.maintenance.create({
        data: {
          reference: await genererReference(tx, 'MNT', new Date()),
          siteId: m.siteId,
          type: m.type,
          categorie: m.categorie,
          equipement: m.equipement,
          equipementCode: m.equipementCode,
          statut: 'PLANIFIEE',
          datePlanifiee: new Date(),
          technicienId: m.technicienId,
          prestataireId: m.prestataireId,
          tachePreventiveKey: m.tachePreventiveKey,
          description: `Reprise de ${m.reference ?? m.id.slice(0, 8)} (invalidée : ${String(motif).trim().slice(0, 150)})`,
        },
        select: { id: true, reference: true },
        });
      }
      return { updated: upd, nouvelle: rep };
    });

    await auditLog(req.user!.id, 'UPDATE', 'maintenances', m.id,
      { action: 'invalidation', motif: String(motif).trim().slice(0, 300), replanifiee: nouvelle?.reference ?? null }, req);
    if (m.technicienId) {
      void notificationService.sendToUser(m.technicienId, {
        type: 'MAINTENANCE',
        title: `Maintenance ${m.reference ?? ''} invalidée`,
        body: `${m.site?.nom ?? 'Site'} : la clôture a été invalidée par le manager. Motif : ${String(motif).trim().slice(0, 150)}${nouvelle ? ` - une reprise est planifiée (${nouvelle.reference}).` : ''}`,
        data: { maintenanceId: m.id },
      }).catch(() => undefined);
    }
    res.json({ success: true, data: { ...updated, replanifiee: nouvelle } });
  } catch (err) { next(err); }
}

/** Lève l'invalidation (manager/admin) - la fiche redevient pleinement valide. Audité. */
export async function retablirMaintenance(req: Request, res: Response, next: NextFunction) {
  try {
    const m = await prisma.maintenance.findUnique({
      where: { id: req.params.id },
      select: { id: true, reference: true, invalideeLe: true, motifInvalidation: true, technicienId: true, site: { select: { nom: true } } },
    });
    if (!m) throw new AppError('Maintenance introuvable', 404);
    if (!m.invalideeLe) throw new AppError("Cette maintenance n'est pas invalidée.", 400);

    const updated = await prisma.maintenance.update({
      where: { id: m.id },
      data: { invalideePar: null, invalideeLe: null, motifInvalidation: null },
    });
    await auditLog(req.user!.id, 'UPDATE', 'maintenances', m.id,
      { action: 'retablissement', motifLeve: m.motifInvalidation }, req);
    if (m.technicienId) {
      void notificationService.sendToUser(m.technicienId, {
        type: 'MAINTENANCE',
        title: `Maintenance ${m.reference ?? ''} rétablie`,
        body: `${m.site?.nom ?? 'Site'} : l'invalidation a été levée, la clôture redevient valide.`,
        data: { maintenanceId: m.id },
      }).catch(() => undefined);
    }
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

/** Clôture une maintenance : durée calculée, pièces ajoutées, relevés énergie (passive), photos (préventive), PDF. */
export async function closeMaintenance(req: Request, res: Response, next: NextFunction) {
  try {
    const { observations, pieces, signaturePath, energie, photos, latitude, longitude, agentPresent, nomAgentSecurite, signatureAgentSecuritePath, verificationLocale, verificationIndisponible, verificationFacteur, verificationEchec } = req.body as {
      observations?: string;
      agentPresent?: boolean;
      nomAgentSecurite?: string;
      signatureAgentSecuritePath?: string;
      verificationLocale?: boolean;
      verificationIndisponible?: boolean;
      verificationEchec?: boolean;
      verificationFacteur?: string;
      pieces?: Record<string, unknown>[];
      signaturePath?: string;
      energie?: Record<string, unknown>;
      photos?: { url: string; key: string }[];
      latitude?: number;
      longitude?: number;
    };
    const existing = await prisma.maintenance.findUnique({
      where: { id: req.params.id },
      include: {
        site: {
          select: {
            id: true, powerConfig: true, latitude: true, longitude: true, code: true, nom: true,
            puissanceGEkva: true, statutGE: true, cuveVolumeLitres: true,
            groupes: { where: { isActive: true }, orderBy: { numero: 'asc' } },
          },
        },
      },
    });
    if (!existing) throw new AppError('Maintenance introuvable', 404);
    assertPeutAgir(req, existing);

    // Rejeu idempotent : une maintenance DÉJÀ clôturée (retry réseau / re-sync)
    // renvoie un succès sans rien réappliquer — le mobile considère l'op terminée.
    if (existing.statut === 'TERMINEE') {
      return res.json({ success: true, data: existing, idempotent: true });
    }
    // Seule une maintenance EN COURS peut être clôturée.
    if (existing.statut !== 'EN_COURS') {
      throw new AppError(`Cette maintenance ne peut pas être clôturée (statut actuel : ${libelle(L_STATUT_MAINTENANCE, existing.statut)}).`, 409);
    }

    // Une maintenance doit avoir été démarrée et durer une durée minimale avant
    // clôture. Le temps SUSPENDU (urgence ailleurs) ne compte pas comme du travail.
    if (!existing.dateDebut) throw new AppError('La maintenance doit être démarrée avant clôture.', 409);
    // Heure de fin TERRAIN (bornée) : sur une clôture rejouée depuis la file, la
    // durée doit se mesurer entre le début et la fin réels de l'intervention.
    const finReelle = dateBornee((req.body as { dateFin?: unknown }).dateFin);
    const ecouleMin = differenceInMinutes(finReelle, existing.dateDebut) - existing.dureeSuspendueMinutes;
    // Durée propre à la tâche pour un APK b52+, durée globale sinon (voir dureeMinExigee).
    const dureeMin = dureeMinExigee(req, existing.tachePreventiveKey);
    if (ecouleMin < dureeMin) {
      throw new AppError(
        `Cette maintenance doit durer au moins ${dureeMin} min de travail avant clôture (démarrée il y a ${ecouleMin} min).`,
        422
      );
    }

    // Tout ticket doit être CLÔTURÉ sur le site.
    assertOnSite(existing.site, latitude, longitude, 'la clôture');

    // Signature du TECHNICIEN obligatoire pour TOUTE clôture (préventive,
    // curative, mouvement) : c'est l'attestation du travail fait. Elle n'était
    // exigée que pour les mouvements d'actif — une préventive pouvait donc être
    // clôturée sans, et le rapport sortait sans signature technicien.
    if (!signaturePath && !existing.signaturePath) {
      throw new AppError('La signature du technicien est requise pour clôturer.', 422);
    }

    // Agent de gardiennage PRÉSENT ⇒ il signe ET il se nomme. Une signature
    // anonyme n'atteste rien : c'est le seul témoin INDÉPENDANT du téléphone
    // du technicien, encore faut-il pouvoir le retrouver et l'interroger.
    if (agentPresent === true && !signatureAgentSecuritePath) {
      throw new AppError("L'agent est déclaré présent : sa signature est requise.", 422);
    }
    if (agentPresent === true && !String(nomAgentSecurite ?? '').trim()) {
      throw new AppError("L'agent est déclaré présent : son nom est requis.", 422);
    }

    // VÉRIFICATION LOCALE de l'identité (empreinte, visage ou code de
    // l'appareil) juste avant de clôturer. Le verrou d'appareil prouve le
    // téléphone ; ceci prouve que son porteur était là - un téléphone prêté
    // déverrouillé passait sans laisser de trace.
    //
    // Exemptions volontaires : les APK antérieurs (qui ne savent pas le faire)
    // et les appareils sans verrou d'écran, qui le DÉCLARENT - on enregistre
    // alors une clôture non vérifiée plutôt que d'enfermer un technicien
    // dehors. Le réglage permet de lever l'exigence sans redéploiement.
    const verifLocale = verificationLocale === true;
    // Règle extraite et testée (utils/verificationCloture.ts) : c'est elle qui
    // a enfermé un technicien sur un site, elle ne vit plus sans test.
    const decision = deciderCloture(
      { verificationLocale, verificationIndisponible, verificationEchec, verificationFacteur },
      {
        appSaitVerifier: appSaitVerifierLocalement(req),
        exigeVerification: getNum('maintenance.verificationLocaleCloture', 1) === 1,
        exigeBiometrie: getNum('maintenance.biometrieStricteCloture', 0) === 1,
      },
    );
    const facteur = decision.facteur;
    if (!decision.autorisee) {
      throw new AppError(
        decision.motif === 'BIOMETRIE_REQUISE'
          ? "Cette clôture exige une empreinte ou une reconnaissance faciale : le code de l'appareil ne suffit pas. "
            + 'Enregistrez votre empreinte dans les réglages du téléphone.'
          : "Vérifiez votre identité (empreinte, visage ou code) avant de clôturer l'intervention.",
        403,
      );
    }

    // Maintenance préventive → minimum de photos requis pour clôturer.
    if (existing.type === 'PREVENTIVE') {
      const dejaPresentes = await prisma.photo.count({
        where: { entityType: 'maintenance', entityId: existing.id },
      });
      const totalPhotos = dejaPresentes + (photos?.length ?? 0);
      if (totalPhotos < MIN_PHOTOS_PREVENTIVE) {
        throw new AppError(
          `Au moins ${MIN_PHOTOS_PREVENTIVE} photos sont requises pour clôturer une maintenance préventive (${totalPhotos} fournie(s)).`,
          422
        );
      }
    }

    // Dépannage curatif (équipement en panne, sans mouvement d'actif) → preuve
    // photo obligatoire : sans ça une panne pouvait être clôturée sans aucune
    // photo. Minimum réglable (défaut 2 : équipement en panne + équipement
    // réparé). Le mouvement d'actif garde sa propre règle ci-dessous.
    if (existing.type === 'CURATIVE' && existing.natureTravaux === 'ENTRETIEN') {
      const minPhotos = getNum('maintenance.minPhotosCurative', 2);
      const dejaPresentes = await prisma.photo.count({ where: { entityType: 'maintenance', entityId: existing.id } });
      const totalPhotos = dejaPresentes + (photos?.length ?? 0);
      if (totalPhotos < minPhotos) {
        throw new AppError(`Au moins ${minPhotos} photos sont requises pour clôturer un dépannage (${totalPhotos} fournie(s)).`, 422);
      }
    }

    // Travail de cycle de vie (pose/dépose/déplacement) → preuve obligatoire : photos + signature.
    if (existing.natureTravaux !== 'ENTRETIEN') {
      const minPhotos = getNum('maintenance.minPhotosMouvement', 2);
      const dejaPresentes = await prisma.photo.count({ where: { entityType: 'maintenance', entityId: existing.id } });
      const totalPhotos = dejaPresentes + (photos?.length ?? 0);
      if (totalPhotos < minPhotos) {
        throw new AppError(`Au moins ${minPhotos} photos sont requises pour valider ce mouvement d'actif (${totalPhotos} fournie(s)).`, 422);
      }
      // La signature technicien est déjà exigée en amont pour toute clôture.
    }

    // Relevés énergie obligatoires selon la config du site, sauf tâches d'exclusion
    // (pylône, terre, désherbage, serrures, climatiseur, extincteurs → photos seules).
    const passive = requiresEnergieReleve(existing);
    let sources = passive ? sourcesForConfig(existing.site.powerConfig) : [];
    // Contrat SOLAIRE : les relevés GE/gasoil et CEET sont HORS périmètre — le
    // technicien solaire ne relève que la puissance solaire (la production
    // détaillée vit dans la checklist). Couvre aussi HYBRIDE_CEET_GE, dont la
    // config n'inclut pas SOLAIRE dans les sources génériques.
    if (passive && SOLAIRE_CATS.includes(existing.categorie)) {
      sources = ['SOLAIRE'];
    }
    const e = energie ?? {};
    const num = (v: unknown): number | null => (v == null || v === '' ? null : Number(v));

    if (passive && sources.length) {
      const missing: string[] = [];
      if (sources.includes('GE')) {
        if (num(e.volumeGasoilLitres) == null) missing.push('volume gasoil dans la cuve');
        const geHours = (e.geHours ?? {}) as Record<string, unknown>;
        const groupes = existing.site.groupes ?? [];
        if (groupes.length) {
          for (const g of groupes) {
            if (num(geHours[g.id]) == null) missing.push(`index horaire GE n°${g.numero}`);
          }
        } else if (num(e.indexHeuresGE) == null) {
          missing.push('index horaire GE');
        }
      }
      if (sources.includes('CEET') && num(e.indexCompteur) == null) missing.push('index compteur CEET');
      if (sources.includes('SOLAIRE') && num(e.puissanceKva) == null) missing.push('puissance solaire');
      if (missing.length) {
        throw new AppError(
          `Paramètres énergie requis pour clôturer cette maintenance passive : ${missing.join(', ')}.`,
          422
        );
      }
    }

    // CHECKLIST contractuelle SOLAIRE : chaque opération du PV doit être
    // statuée (Conforme / Non conforme / N-A) — c'est elle qui remplace le
    // rapport Word. Validée AVANT toute écriture.
    const itemsAttendus = existing.tachePreventiveKey ? CHECKLIST_SOLAIRE[existing.tachePreventiveKey] : undefined;
    type LigneChecklist = { cle: string; resultat: string; valeur?: string | null; commentaire?: string | null };
    let checklistValidee: LigneChecklist[] = [];
    if (itemsAttendus) {
      const brut = ((req.body as Record<string, unknown>).checklist ?? []) as LigneChecklist[];
      const parCle = new Map(Array.isArray(brut) ? brut.map((l) => [String(l.cle), l]) : []);
      const manquants: string[] = [];
      for (const item of itemsAttendus) {
        const l = parCle.get(item.cle);
        const resultat = l ? String(l.resultat).toUpperCase() : '';
        if (!RESULTATS_CHECKLIST.includes(resultat as never)) { manquants.push(item.libelle); continue; }
        checklistValidee.push({
          cle: item.cle,
          resultat,
          valeur: l?.valeur ? String(l.valeur).slice(0, 200) : null,
          commentaire: l?.commentaire ? String(l.commentaire).slice(0, 300) : null,
        });
      }
      if (manquants.length) {
        throw new AppError(
          `Checklist solaire incomplète - statuez chaque opération (Conforme, Non conforme ou N-A) : ${manquants.slice(0, 3).join(' ; ')}${manquants.length > 3 ? ` (+${manquants.length - 3} autres)` : ''}.`,
          422
        );
      }
    }

    // Vraisemblance des relevés : valeurs inhabituelles (jauge > cuve, index qui
    // recule, bond impossible…) → 422 avec la liste, jusqu'à confirmation
    // explicite du technicien (confirmerVraisemblance: true). La confirmation
    // est ensuite tracée dans les observations + le journal d'audit.
    const confirmeVraisemblance = (req.body as Record<string, unknown>).confirmerVraisemblance === true;
    const avertissements = passive && sources.length
      ? await verifierClotureEnergie(existing.site, e, sources, existing.id)
      : [];
    if (avertissements.length && !confirmeVraisemblance) {
      return res.status(422).json({
        success: false,
        error: 'Certaines valeurs saisies semblent inhabituelles - vérifiez puis confirmez.',
        confirmationRequise: true,
        avertissements,
      });
    }

    const dateFin = finReelle;
    const dateDebut = existing.dateDebut ?? dateFin;
    // Durée TRAVAILLÉE : les suspensions (urgences ailleurs) sont décomptées.
    const dureeMinutes = Math.max(0, differenceInMinutes(dateFin, dateDebut) - existing.dureeSuspendueMinutes);

    // Vidange GE confirmée (case cochée à la clôture) : l'index horaire saisi
    // devient la référence de l'actif, et la fiche/PDF le mentionne.
    const geHoursBody = (e.geHours ?? {}) as Record<string, unknown>;
    const vidangeIds = new Set((Array.isArray(e.vidangeGeIds) ? e.vidangeGeIds : []).map(String));
    const vidanges = (existing.site.groupes ?? [])
      .filter((g) => vidangeIds.has(g.id))
      .map((g) => ({ id: g.id, numero: g.numero, index: num(geHoursBody[g.id]) }))
      .filter((v) => v.index != null);
    const obsFinal = [
      vidanges.length ? `Vidange effectuée : ${vidanges.map((v) => `GE n°${v.numero} (index ${v.index} h)`).join(', ')}.` : '',
      observations ?? '',
      // Confirmation malgré avertissements de vraisemblance → tracée et visible (fiche + PDF).
      avertissements.length && confirmeVraisemblance ? traceConfirmation(avertissements) : '',
    ].filter(Boolean).join('\n') || undefined;

    // Les anomalies confirmées deviennent des DONNÉES : la phrase ajoutée aux
    // observations reste lisible sur la fiche, mais elle ne se compte pas.
    if (avertissements.length && confirmeVraisemblance) {
      await enregistrerAnomalies(avertissements, {
        source: 'MAINTENANCE', siteId: existing.siteId, maintenanceId: existing.id,
        technicienId: existing.technicienId ?? req.user!.id, confirmee: true,
      });
    }

    // Pièces assainies + rapprochées AVANT d'ouvrir la transaction : la lecture
    // du catalogue n'a rien à faire sous le verrou consultatif du site.
    const piecesPropres = pieces?.length ? await rapprocherPieces(pieces as PieceSaisie[]) : [];

    // Écritures ATOMIQUES : pièces, photos, passage TERMINEE, relevés énergie ET
    // mouvement d'actif dans une seule transaction → tout réussit ou tout est annulé
    // (plus de maintenance TERMINEE avec actif non déplacé). Retry sur collision de
    // numéro GE (P2002), car nextNumeroGE est un read-then-write.
    const runClose = () =>
      prisma.$transaction(async (tx) => {
        // Verrou consultatif par site : sérialise clôtures et dépotages concurrents
        // du même site AVANT le calcul de consommation gasoil (évite que deux
        // clôtures lisent le même relevé précédent → conso comptée deux fois).
        // $executeRaw : le retour `void` du verrou n'est pas désérialisable par $queryRaw.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'carb:' + existing.siteId})::bigint)`;
        // VERROU anti-double-clôture concurrente : le passage EN_COURS→TERMINEE
        // est fait EN PREMIER et conditionné. Postgres verrouille la ligne ; une
        // 2e transaction concurrente attend le commit puis voit statut TERMINEE →
        // count 0 → on abandonne (rejeu idempotent), aucune écriture dupliquée.
        const verrou = await tx.maintenance.updateMany({
          where: { id: req.params.id, statut: 'EN_COURS' },
          data: {
            // TERMINÉES, sans choix possible : le document rend compte de ce qui a
      // été FAIT et se signe. Une intervention planifiée ou en cours n'a ni
      // relevés, ni photos, ni signature - elle gonflerait le rapport de pages
      // vides et ferait signer un travail qui n'a pas eu lieu. Ce qui n'a pas
      // été fait est déjà en couverture, dans les tâches dues non réalisées.
      statut: 'TERMINEE', dateFin, dureeMinutes, observations: obsFinal, signaturePath,
            verifieeLocalement: verifLocale,
            verificationFacteur: facteur,
            ...(typeof agentPresent === 'boolean' ? { agentPresent } : {}),
            ...(nomAgentSecurite ? { nomAgentSecurite: String(nomAgentSecurite).slice(0, 100) } : {}),
            ...(signatureAgentSecuritePath ? { signatureAgentSecuritePath: String(signatureAgentSecuritePath) } : {}),
          },
        });
        if (verrou.count === 0) throw Object.assign(new Error('ALREADY_CLOSED'), { alreadyClosed: true });

        if (piecesPropres.length) {
          await tx.pieceRechange.createMany({
            data: piecesPropres.map((p) => ({ ...p, maintenanceId: existing.id })),
          });
        }
        // Photos prises sur place (carte GE, compteur CEET, activités)
        if (photos?.length) {
          await tx.photo.createMany({
            data: photos
              .filter((p) => p && p.url && p.key)
              .map((p) => ({ entityType: 'maintenance', entityId: existing.id, url: p.url, minioKey: p.key, phase: 'APRES' })),
          });
        }

        // Checklist solaire : une ligne par opération du PV ; les
        // NON-CONFORMITÉS ouvrent UNE maintenance corrective planifiée chez le
        // même prestataire — le panneau fissuré ne meurt plus dans un Word.
        if (checklistValidee.length) {
          await tx.maintenanceChecklist.createMany({
            data: checklistValidee.map((l) => ({ ...l, maintenanceId: existing.id })),
            skipDuplicates: true,
          });
          const nc = checklistValidee.filter((l) => l.resultat === 'NON_CONFORME');
          if (nc.length) {
            const libelles = nc.map((l) => {
              const item = (CHECKLIST_SOLAIRE[existing.tachePreventiveKey!] ?? []).find((i) => i.cle === l.cle);
              return `- ${item?.libelle ?? l.cle}${l.commentaire ? ` (${l.commentaire})` : ''}`;
            });
            await tx.maintenance.create({
              data: {
                reference: await genererReference(tx, 'MNT', new Date()),
                siteId: existing.siteId,
                type: 'CURATIVE',
                categorie: 'SOLAIRE',
                equipement: 'Levée des non-conformités solaires',
                description: `Non-conformités relevées à la clôture de ${existing.reference ?? 'la visite'} :\n${libelles.join('\n')}`,
                statut: 'PLANIFIEE',
                datePlanifiee: new Date(Date.now() + 7 * 86400000),
                prestataireId: existing.prestataireId,
              },
            });
          }
        }

        let m = await tx.maintenance.findUniqueOrThrow({ where: { id: req.params.id } });

        // Relevés énergie (un par source), consommations calculées par différence.
        let analyseEnergie: string | null = null;
        if (passive && sources.length) {
          const techId = existing.technicienId ?? req.user!.id;
          for (const source of sources) {
            if (source === 'GE') {
              // Hauteur mesurée envoyée par le mobile : cuve calculable → le
              // serveur convertit et FAIT FOI pour le niveau (même moteur que
              // le client) ; la mesure brute est conservée sur le relevé.
              const hauteurCuveCm = num(e.hauteurCuveCm);
              let tank = num(e.volumeGasoilLitres);
              if (hauteurCuveCm != null) {
                const calc = litresPourHauteur(await configCuveDuSite(existing.siteId), hauteurCuveCm);
                if (calc != null) tank = calc;
              }
              const geHours = (e.geHours ?? {}) as Record<string, unknown>;
              const groupes = existing.site.groupes ?? [];
              let gasoilConso: number | null = null;
              let gasoilCost: number | null = null;
              const prevTank = await tx.releveEnergie.findFirst({
                where: { siteId: existing.siteId, source: 'GE', volumeGasoilLitres: { not: null }, maintenanceId: { not: existing.id } },
                orderBy: { dateReleve: 'desc' },
              });
              if (prevTank?.volumeGasoilLitres != null && tank != null) {
                const depots = await tx.depotage.aggregate({
                  where: { siteId: existing.siteId, dateDepotage: { gt: prevTank.dateReleve, lte: dateFin } },
                  _sum: { volumeLitres: true },
                });
                const ajout = Number(depots._sum.volumeLitres ?? 0);
                gasoilConso = Math.max(0, Number(prevTank.volumeGasoilLitres) + ajout - tank);
                gasoilCost = Math.round(gasoilConso * GE_PARAMS.prixLitreFCFA);
              }
              const cibles = groupes.length ? groupes : [null];
              let first = true;
              let expectedGasoil = 0;
              let hasHeures = false;
              for (const g of cibles) {
                const hIndex = g ? num(geHours[g.id]) : num(e.indexHeuresGE);
                const prevGe = await tx.releveEnergie.findFirst({
                  where: { siteId: existing.siteId, source: 'GE', maintenanceId: { not: existing.id }, ...(g ? { groupeId: g.id } : {}) },
                  orderBy: { dateReleve: 'desc' },
                });
                const data: Prisma.ReleveEnergieUncheckedCreateInput = {
                  siteId: existing.siteId, dateReleve: dateFin, source: 'GE',
                  technicienId: techId, maintenanceId: existing.id,
                  groupeId: g?.id, indexHeuresGE: hIndex,
                };
                if (prevGe?.indexHeuresGE != null && hIndex != null) {
                  const heures = Math.max(0, hIndex - Number(prevGe.indexHeuresGE));
                  data.heuresFonctGE = heures;
                  if (heures > 0) {
                    const kva = g ? Number(g.puissanceKva) : Number(existing.site.puissanceGEkva);
                    const statut = g ? g.statut : existing.site.statutGE;
                    expectedGasoil += expectedGasoilGE(kva, statut, heures);
                    hasHeures = true;
                  }
                }
                if (first) {
                  data.volumeGasoilLitres = tank;
                  data.hauteurCuveCm = hauteurCuveCm;
                  data.gasoilConsommeLitres = gasoilConso;
                  data.coutEstime = gasoilCost;
                  first = false;
                }
                await tx.releveEnergie.create({ data });
              }
              analyseEnergie = analyseGasoilCoherence({ consomme: gasoilConso, attendu: expectedGasoil, hasHeures, seuilPct: seuilEcartGasoilPct() });
            } else if (source === 'CEET') {
              const index = num(e.indexCompteur);
              const prev = await tx.releveEnergie.findFirst({
                where: { siteId: existing.siteId, source: 'CEET', maintenanceId: { not: existing.id } },
                orderBy: { dateReleve: 'desc' },
              });
              const data: Prisma.ReleveEnergieUncheckedCreateInput = {
                siteId: existing.siteId, dateReleve: dateFin, source: 'CEET',
                technicienId: techId, maintenanceId: existing.id, indexCompteur: index,
              };
              if (prev?.indexCompteur != null && index != null) {
                const kwh = Math.max(0, index - Number(prev.indexCompteur));
                data.consommationKwh = kwh;
                data.coutEstime = Math.round(kwh * TARIF_CEET_FCFA);
              }
              await tx.releveEnergie.create({ data });
            } else if (source === 'SOLAIRE') {
              await tx.releveEnergie.create({
                data: {
                  siteId: existing.siteId, dateReleve: dateFin, source: 'SOLAIRE',
                  technicienId: techId, maintenanceId: existing.id, puissanceKva: num(e.puissanceKva),
                },
              });
            }
          }
        }
        if (analyseEnergie) {
          m = await tx.maintenance.update({ where: { id: req.params.id }, data: { analyseEnergie } });
        }

        // Vidange confirmée → l'index saisi devient la référence du GE (atomique
        // avec la clôture : pas de vidange enregistrée si la clôture échoue).
        for (const v of vidanges) {
          await tx.groupeElectrogene.update({
            where: { id: v.id },
            data: { indexHeuresDerniereVidange: v.index!, dateDerniereVidange: dateFin },
          });
        }

        // Mouvement d'actif (pose/dépose/déplacement), atomique avec le passage TERMINEE.
        await applyMouvementActif(tx, existing);
        return m;
      }, { timeout: 15000, maxWait: 5000 }); // marge pour les sites multi-GE / base lente (défaut 5s trop court)

    let updated;
    for (let attempt = 0; attempt < 4; attempt++) {
      try { updated = await runClose(); break; }
      catch (err) {
        // Course concurrente perdue : l'autre transaction a clôturé → rejeu idempotent.
        if ((err as { alreadyClosed?: boolean }).alreadyClosed) {
          const m = await prisma.maintenance.findUnique({ where: { id: req.params.id } });
          return res.json({ success: true, data: m, idempotent: true });
        }
        if ((err as { code?: string }).code === 'P2002' && attempt < 3) continue; // collision numéro GE → retry
        throw err;
      }
    }
    if (!updated) throw new AppError('Échec de la clôture (réessayez).', 500);

    // Rapport PDF : généré HORS transaction (I/O MinIO). Best-effort — la clôture est
    // déjà validée, un échec PDF ne doit pas l'annuler.
    try {
      // Rapport COMPLET (photos + relevés + signatures) — même contenu que le
      // téléchargement à la demande. Avant, la version stockée passait le
      // record brut : ni photos, ni relevés, ni signatures.
      const pdf = await genererPdfMaintenanceComplet(req.params.id);
      if (pdf) {
        const stored = await uploadBuffer(pdf, `maintenance-${req.params.id}.pdf`, 'application/pdf', 'rapports');
        updated = await prisma.maintenance.update({ where: { id: req.params.id }, data: { rapportPdfPath: stored.key } });
      }
    } catch { /* PDF non bloquant : la clôture reste valide */ }

    await auditLog(req.user!.id, 'CLOSE', 'maintenances', existing.id, {
      dureeMinutes,
      ...(avertissements.length && confirmeVraisemblance ? { avertissementsConfirmes: avertissements } : {}),
    }, req);
    void notifierAction({
      domaine: 'MAINTENANCE', evenement: 'CLOTURE', siteNom: existing.site.nom ?? existing.site.code, siteId: existing.siteId,
      technicienId: existing.technicienId ?? req.user!.id,
      detail: `${existing.type === 'PREVENTIVE' ? 'préventive' : 'curative'}${existing.reference ? ` (${existing.reference})` : ''}`,
    });
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

/** Retourne (ou génère à la volée) le PDF d'une maintenance. */
/**
 * Assemble le PDF COMPLET d'une maintenance : mêmes données pour le rapport
 * généré à la clôture (stocké) que pour le téléchargement à la demande —
 * photos avant/après, relevés énergie et LES DEUX signatures (technicien +
 * agent de sécurité). Chaque fichier MinIO est best-effort. Renvoie null si la
 * maintenance est introuvable.
 */
/**
 * Charge tout ce qu'un rapport d'intervention affiche : l'intervention, ses
 * relevés, ses pièces, ses photos (téléchargées depuis MinIO) et ses
 * signatures. Séparé du rendu pour qu'un recueil de période puisse assembler
 * plusieurs interventions dans UN document sans dupliquer cette collecte.
 */
/**
 * ÉCHANTILLON de photos pour le recueil : on n'embarque pas les douze.
 *
 * Deux exigences que « au hasard » ne satisferait pas seul :
 *  - REPRODUCTIBLE : un tirage vraiment aléatoire donnerait deux documents
 *    différents pour la même période, et un auditeur qui compare deux copies
 *    y verrait une manipulation. Le tirage est donc dérivé de l'identifiant de
 *    l'intervention : dispersé, mais identique à chaque édition.
 *  - AVANT *et* APRÈS : un échantillon qui ne montrerait que l'après ne prouve
 *    rien. Tant que les deux phases existent, chacune garde au moins une photo.
 */
export function echantillonner<T>(liste: T[], combien: number, graine: string): T[] {
  if (liste.length <= combien) return liste;
  // Hachage de la graine (FNV-1a), puis AVALANCHE par élément. La première
  // version hachait « graine:index » d'un bloc : l'index ne changeait que les
  // bits de poids faible, si bien que six photos n'avaient que huit ordres
  // possibles — deux d'entre elles sortaient deux fois trop souvent, et deux
  // interventions différentes tiraient les mêmes. Mesuré, puis corrigé.
  let base = 2166136261;
  for (const c of graine) base = Math.imul(base ^ c.charCodeAt(0), 16777619);
  const melanger = (x: number): number => {
    let v = Math.imul(x ^ (x >>> 16), 2246822507);
    v = Math.imul(v ^ (v >>> 13), 3266489909);
    return (v ^ (v >>> 16)) >>> 0;
  };
  const rang = liste.map((item, i) => ({ item, cle: melanger(base + Math.imul(i, 0x9E3779B1)) }));
  rang.sort((a, b) => a.cle - b.cle);
  return rang.slice(0, combien).map((r) => r.item);
}

export async function chargerDonneesRapport(
  id: string,
): Promise<MaintenancePdfData | null> {
  const maintenance = await prisma.maintenance.findUnique({
    where: { id },
    include: {
      site: true,
      technicien: { select: { nom: true, prenom: true } },
      prestataire: { select: { nom: true } },
      pieces: true,
      releves: { include: { groupe: { select: { numero: true } } }, orderBy: { source: 'asc' } },
      incident: { select: { id: true, reference: true, signaturePath: true, signatureAgentSecuritePath: true, nomAgentSecurite: true } },
    },
  });
  if (!maintenance) return null;

  let photos = await prisma.photo.findMany({
    where: { entityType: 'maintenance', entityId: maintenance.id },
    orderBy: { createdAt: 'asc' },
    select: { minioKey: true, phase: true },
  });
  // Curative AUTO-CRÉÉE à la résolution d'un incident : aucune preuve propre,
  // celles exigées à la clôture vivent sur l'incident lié — le PDF les reprend
  // (photos sans phase → présentées côté « après intervention »).
  const preuvesIncident = photos.length === 0 && !maintenance.signaturePath && maintenance.incident;
  if (preuvesIncident) {
    photos = (await prisma.photo.findMany({
      where: { entityType: 'incident', entityId: maintenance.incident!.id },
      orderBy: { createdAt: 'asc' },
      select: { minioKey: true, phase: true },
    })).map((p) => ({ ...p, phase: p.phase ?? 'APRES' }));
  }
  const charger = async (key?: string | null): Promise<Buffer | null> => {
    if (!key) return null;
    try { return await getObjectBuffer(key); } catch { return null; }
  };
  // Rapport unitaire : jusqu'à 6 photos par phase (grille 3 par ligne). Le
  // rapport mensuel d'activité, lui, charge ses photos par SITE et ne passe
  // plus par ici.
  const quota = (): number => 6;
  const bufsPhase = async (phase: string) => {
    const liste = photos.filter((p) => p.phase === phase);
    const retenues = echantillonner(liste, quota(), `${id}:${phase}`);
    const bufs = (await Promise.all(retenues.map((p) => charger(p.minioKey)))).filter(Boolean) as Buffer[];
    return { bufs, total: liste.length };
  };
  const [avant, apres, signatureTechnicien, signatureAgent] = await Promise.all([
    bufsPhase('AVANT'),
    bufsPhase('APRES'),
    charger(preuvesIncident ? maintenance.incident!.signaturePath : maintenance.signaturePath),
    charger(preuvesIncident ? maintenance.incident!.signatureAgentSecuritePath : maintenance.signatureAgentSecuritePath),
  ]);

  return {
    ...maintenance,
    dureeSuspendueMinutes: maintenance.dureeSuspendueMinutes,
    releves: maintenance.releves.map((r) => ({
      source: r.source,
      groupeNumero: r.groupe?.numero ?? null,
      indexHeuresGE: r.indexHeuresGE != null ? Number(r.indexHeuresGE) : null,
      heuresFonctGE: r.heuresFonctGE != null ? Number(r.heuresFonctGE) : null,
      volumeGasoilLitres: r.volumeGasoilLitres != null ? Number(r.volumeGasoilLitres) : null,
      gasoilConsommeLitres: r.gasoilConsommeLitres != null ? Number(r.gasoilConsommeLitres) : null,
      indexCompteur: r.indexCompteur != null ? Number(r.indexCompteur) : null,
      consommationKwh: r.consommationKwh != null ? Number(r.consommationKwh) : null,
      puissanceKva: r.puissanceKva != null ? Number(r.puissanceKva) : null,
    })),
    photosAvant: avant.bufs,
    totalPhotosAvant: avant.total,
    photosApres: apres.bufs,
    totalPhotosApres: apres.total,
    signatureTechnicien,
    signatureAgent,
    ...(preuvesIncident
      ? { nomAgentSecurite: maintenance.incident!.nomAgentSecurite ?? maintenance.nomAgentSecurite,
          notePreuves: `Preuves reprises de l'incident ${maintenance.incident!.reference ?? ''} (curative créée à sa résolution).`.replace('  ', ' ') }
      : {}),
  } as MaintenancePdfData;
}

/** Rapport unitaire : chargement + rendu (inchangé pour les appelants). */
export async function genererPdfMaintenanceComplet(id: string): Promise<Buffer | null> {
  const donnees = await chargerDonneesRapport(id);
  return donnees ? generateMaintenancePdf(donnees) : null;
}

/**
 * RAPPORT MENSUEL D'ACTIVITÉ d'un prestataire sur un lot — un document unique
 * où CHAQUE intervention terminée est rendue exactement comme son rapport
 * unitaire, sous une couverture co-signée.
 *
 * Bornes de date : `dateFin`, la date qui fait foi dans un rapport de période.
 *
 * PLAFOND. Chaque rapport embarque jusqu'à 12 photos, soit ~3 Mo : deux cents
 * interventions feraient un document de 600 Mo, intransmissible. Au-delà du
 * plafond réglable, on REFUSE en disant quoi resserrer, plutôt que de fabriquer
 * un fichier que personne ne pourra ouvrir.
 *
 * Construit le document et le renvoie : le téléchargement et l'ENVOI PAR
 * E-MAIL passent tous deux par ici, sans quoi les deux chemins de génération
 * finiraient par diverger - et c'est une pièce de facturation.
 */
export async function construireRapportActivite(
  /** Qui demande. `null` = le serveur lui-même (archivage mensuel) : aucun
   *  périmètre de compte ne s'applique alors. */
  userId: string | null,
  q: Record<string, string>,
): Promise<{ pdf: Buffer; nomFichier: string; nb: number; periode: string; reference: string; prestataire: string; sites: number }> {
    const { mois, du, au, type, prestataire_id, lot_id, site_id, contrat } = q;
    // PASSIF ou SOLAIRE : deux contrats, deux découpages de lots, deux
    // catalogues de tâches. Un rapport ne mélange jamais les deux - ils ne se
    // signent pas ensemble et parfois pas avec le même prestataire.
    const solaire = contrat === 'SOLAIRE';
    // UN PRESTATAIRE, UN LOT, À LA FOIS. Le couple prestataire × lot est le
    // découpage CONTRACTUEL : c'est lui qu'on signe, qu'on facture et qu'on
    // conteste. Un rapport à cheval sur plusieurs lots ou plusieurs
    // prestataires n'a pas de destinataire unique, donc pas de visa possible -
    // et il obligeait le lecteur à trier lui-même ce qui le concerne.
    if (!prestataire_id || !lot_id) {
      throw new AppError("Sélectionnez un prestataire et un lot : le rapport s'édite pour un lot d'un prestataire.", 422);
    }

    // MOIS CALENDAIRE par défaut. Le dû contractuel se compte par mois (une
    // tâche mensuelle est due une fois dans le mois, une trimestrielle une fois
    // par trimestre) : sur « du 12 au 27 », les tâches manquantes n'auraient
    // aucun sens. Deux dates restent acceptées pour une extraction libre, mais
    // elles DÉSACTIVENT ce bloc.
    const m = /^(\d{4})-(\d{2})$/.exec(mois ?? '');
    if (mois && !m) throw new AppError('Mois invalide (format AAAA-MM).', 422);
    const moisCible = m ? `${m[1]}-${m[2]}` : null;
    const bornes: Record<string, Date> = {};
    if (moisCible) {
      const [a, mo] = [Number(m![1]), Number(m![2])];
      if (mo < 1 || mo > 12) throw new AppError('Mois invalide (01 à 12).', 422);
      bornes.gte = new Date(a, mo - 1, 1);
      bornes.lte = endOfDay(new Date(a, mo, 0));
    } else {
      if (du) bornes.gte = startOfDay(parseISO(du));
      if (au) bornes.lte = endOfDay(parseISO(au));
      for (const [cle, valeur] of Object.entries(bornes)) {
        if (Number.isNaN(valeur.getTime())) throw new AppError(`Date ${cle === 'gte' ? 'de début' : 'de fin'} invalide (AAAA-MM-JJ).`, 422);
      }
    }

    const perimetre = userId ? await sitePerimetre(userId) : {};
    const restreint = isRestreint(perimetre);
    const filtreSite = { ...(solaire ? { lotSolaireId: lot_id } : { lotId: lot_id }), ...(restreint ? perimetre : {}) };
    const where: Record<string, unknown> = {
      statut: 'TERMINEE',
      ...(type ? { type } : {}),
      ...(prestataire_id ? { prestataireId: prestataire_id } : {}),
      ...(site_id ? { siteId: site_id } : {}),
      ...(Object.keys(bornes).length ? { dateFin: bornes } : {}),
      ...(Object.keys(filtreSite).length ? { site: filtreSite } : {}),
      ...(restreint && userId ? { AND: [await contratMaintenancePerimetre(userId)] } : {}),
    };

    // Photos par PAGE SITE : autant que la page en accepte, dans la limite de
    // ce réglage. Rééchantillonnées, elles pèsent ~12 Ko pièce - le document
    // part par e-mail à des superviseurs qui valident une facturation.
    // 0 = rapport sans photo.
    const photosParSite = getNum('maintenance.photosParSiteRapport', 8);
    const plafond = getNum('maintenance.maxRapportsPdf', 200);
    const total = await prisma.maintenance.count({ where });
    if (total === 0) throw new AppError('Aucune intervention ne correspond à ces critères.', 404);
    // LE RAPPORT D'UN MOIS N'EST JAMAIS BLOQUÉ. C'est la pièce de facturation
    // d'un lot d'un prestataire : elle ne se découpe pas, et le plafond la
    // faisait échouer en silence à l'archivage (lots de plus de 200
    // interventions non publiés en novembre 2026). Son poids ne suit d'ailleurs
    // pas le nombre d'interventions : une page par site, photos bornées par
    // page, et l'envoi passe en lien au-delà de rapport.tailleMaxPieceJointeMo.
    // Le plafond ne garde que l'extraction libre (deux dates), qui peut couvrir
    // une année entière.
    if (!moisCible && total > plafond) {
      throw new AppError(
        `${total} interventions correspondent, au-delà du plafond de ${plafond} pour une extraction libre. `
        + 'Resserrez la période, ou choisissez un mois : le rapport mensuel n\'a pas de plafond.',
        422,
      );
    }

    const lignes = await prisma.maintenance.findMany({
      where,
      orderBy: [{ dateFin: 'asc' }],
      select: {
        id: true, type: true, prestataireId: true, siteId: true, dureeMinutes: true,
        reference: true, dateFin: true, equipement: true, tachePreventiveKey: true,
        invalideeLe: true, motifInvalidation: true,
        nomAgentSecurite: true, signatureAgentSecuritePath: true,
        technicien: { select: { nom: true, prenom: true } },
        prestataire: { select: { nom: true, logoPath: true } },
        site: { select: { nom: true } },
        pieces: { select: { nom: true, reference: true, quantite: true } },
        incident: {
          select: {
            reference: true, statut: true, dateOuverture: true, dateResolution: true,
            actionCorrective: true, site: { select: { nom: true } },
          },
        },
      },
    });

    // Une intervention INVALIDÉE (contestée par un manager) ne compte NULLE
    // PART : ni dans les totaux, ni dans les pièces, ni dans les heures. Elle
    // reste visible sur la page du site, avec son motif - mais la facturer
    // reviendrait à payer un travail refusé.
    const lignesValides = lignes.filter((l) => !l.invalideeLe);

    // ── SYNTHÈSE. Ce qu'aucune page individuelle ne peut donner : l'état des
    //    incidents à la date d'édition, et le cumul des pièces remplacées.
    const CLOS = ['RESOLU', 'CLOS'];
    const incidents = lignesValides
      .filter((l) => l.incident)
      .map((l) => {
        const i = l.incident!;
        const quand = i.dateResolution ?? i.dateOuverture;
        return {
          reference: i.reference ?? '-',
          site: i.site?.nom ?? l.site?.nom ?? '-',
          statut: i.statut,
          clos: CLOS.includes(i.statut),
          date: quand ? new Date(quand).toLocaleDateString('fr-FR') : '-',
          // Un incident encore ouvert n'a pas d'action corrective : le dire,
          // plutôt que de laisser une case vide qu'on lira comme un oubli.
          action: i.actionCorrective ?? (CLOS.includes(i.statut) ? '-' : 'en cours de traitement'),
        };
      })
      // Les non clôturés d'abord : ce sont eux qui appellent une décision.
      .sort((a, b) => Number(a.clos) - Number(b.clos) || a.reference.localeCompare(b.reference));

    // Agrégat des pièces : même pièce sur plusieurs interventions = une ligne,
    // avec le nombre de sites concernés (une quantité seule ne dit pas si
    // c'est un site qui consomme ou tout le parc).
    const parPiece = new Map<string, { nom: string; reference: string; quantite: number; sites: Set<string> }>();
    for (const l of lignesValides) {
      for (const p of l.pieces) {
        const cle = `${p.nom.trim().toLowerCase()}|${(p.reference ?? '').trim().toLowerCase()}`;
        const e = parPiece.get(cle) ?? { nom: p.nom, reference: p.reference ?? '', quantite: 0, sites: new Set<string>() };
        e.quantite += p.quantite;
        e.sites.add(l.site?.nom ?? l.id);
        parPiece.set(cle, e);
      }
    }
    const pieces = [...parPiece.values()]
      .map((e) => ({ nom: e.nom, reference: e.reference, quantite: e.quantite, sites: e.sites.size }))
      .sort((a, b) => b.quantite - a.quantite || a.nom.localeCompare(b.nom));

    // Pas de flèche « → » : la police standard du PDF (Helvetica/WinAnsi) ne la
    // contient pas et l'imprime en « !' ». Constaté à la première édition.
    // ── LOGO DU PRESTATAIRE. Affiché seulement si le recueil ne couvre QU'UN
    //    prestataire : sur un périmètre mixte, montrer l'un des logos laisserait
    //    croire que le document ne concerne que celui-là. Décision du 24/09/2026.
    const idsPrestataires = new Set(lignesValides.map((l) => l.prestataireId).filter(Boolean));
    let prestataireGarde: { nom: string; logo?: Buffer | null } | undefined;
    if (idsPrestataires.size === 1) {
      const p = lignesValides.find((l) => l.prestataire)?.prestataire;
      if (p) {
        let logo: Buffer | null = null;
        if (p.logoPath) {
          // Un logo introuvable ou illisible ne doit pas faire échouer un
          // document de quarante interventions : on édite sans.
          try { logo = await getObjectBuffer(p.logoPath); } catch { logo = null; }
        }
        prestataireGarde = { nom: p.nom, logo };
      }
    }

    // ── TÂCHES DUES ET NON RÉALISÉES. Un recueil ne montre que ce qui a été
    //    fait ; un auditeur cherche d'abord ce qui ne l'a pas été. Calculé par
    //    le MÊME moteur que le rapport de conformité — deux chiffres qui se
    //    contrediraient seraient pires que pas de chiffre du tout.
    const manquantes: Array<{ site: string; taches: string[] }> = [];
    const justifiees: Array<{ site: string; taches: string[]; periode: string; motif: string }> = [];
    const aJustifier: Array<{ siteId: string; site: string; taches: string[] }> = [];
    let sitesSansDu = 0;
    // Sites du périmètre contractuel : ils servent DEUX fois - au calcul des
    // tâches manquantes, et aux pages par site.
    const sitesPages = await prisma.site.findMany({
      where: {
        isActive: true,
        ...filtreSite,
        ...(prestataire_id
          ? (solaire
            ? { lotSolaire: { assignments: { some: { prestataireId: prestataire_id, scope: 'SOLAIRE' } } } }
            : { lot: { assignments: { some: { prestataireId: prestataire_id, scope: { in: ['PASSIVE', 'LES_DEUX'] } } } } })
          : {}),
      },
      select: {
        id: true, nom: true, code: true, region: true, powerConfig: true, typePylone: true,
        hasClimatiseur: true, hasExtincteurs: true, statutGE: true, cuveVolumeLitres: true,
      },
      orderBy: { nom: 'asc' },
      take: 1000,
    });
    if (moisCible) {
      const sitesPerimetre = sitesPages;
      if (sitesPerimetre.length) {
        const catalogueManquantes = solaire ? tachesCatalogueSolaire() : tachesCataloguePassif();
        const duParSite = await calculerDuParSite(sitesPerimetre, [moisCible], moisCible, catalogueManquantes);
        const catalogue = catalogueManquantes;
        const libelleTache = new Map(catalogue.map((t) => [t.key, `${t.numero}. ${t.libelle}`]));
        for (const site of sitesPerimetre) {
          const etat = duParSite.get(site.id);
          if (!etat) { sitesSansDu++; continue; }
          const nok = Object.entries(etat.statuts)
            .filter(([, v]) => v === 'NOK')
            .map(([k]) => libelleTache.get(k) ?? k);
          if (nok.length) manquantes.push({ site: site.nom, taches: nok });
          const just = Object.entries(etat.statuts)
            .filter(([, v]) => v === 'JUSTIFIE')
            .map(([k]) => libelleTache.get(k) ?? k);
          if (just.length) aJustifier.push({ siteId: site.id, site: site.nom, taches: just });
        }
        // Période et motif de l'inaccessibilité qui justifie (celles qui touchent le mois).
        if (aJustifier.length) {
          const [ay, am] = moisCible.split('-').map(Number);
          const debutM = new Date(Date.UTC(ay, am - 1, 1));
          const finM = new Date(Date.UTC(ay, am, 1));
          const periodes = await prisma.inaccessibiliteSite.findMany({
            where: {
              siteId: { in: aJustifier.map((j) => j.siteId) },
              debutLe: { lt: finM }, OR: [{ finLe: null }, { finLe: { gte: debutM } }],
            },
            orderBy: { debutLe: 'asc' },
            select: { siteId: true, debutLe: true, finLe: true, motif: true },
          });
          const jour = (d: Date) => d.toLocaleDateString('fr-FR', { timeZone: 'UTC' });
          for (const j of aJustifier) {
            const ps = periodes.filter((p) => p.siteId === j.siteId);
            justifiees.push({
              site: j.site,
              taches: j.taches,
              periode: ps.map((p) => `du ${jour(p.debutLe)}${p.finLe ? ` au ${jour(p.finLe)}` : ' (non rétabli)'}`).join(' ; '),
              motif: [...new Set(ps.map((p) => p.motif))].join(' ; '),
            });
          }
        }
        manquantes.sort((a, b) => b.taches.length - a.taches.length || a.site.localeCompare(b.site));
      }
    }

    // ── UNE PAGE PAR SITE. Le superviseur valide site par site : ce qui était
    //    dû ce mois-ci, ce qui a été fait, quand, par qui - et les photos.
    const pagesSites: PageSiteRapport[] = [];
    /** Un objet illisible ne doit pas faire échouer le document : on édite sans. */
    const charger = async (cle: string): Promise<Buffer | null> => {
      try { return await getObjectBuffer(cle); } catch { return null; }
    };
    if (sitesPages.length) {
      const catalogue = solaire ? tachesCatalogueSolaire() : tachesCataloguePassif();
      const duParSite = moisCible ? await calculerDuParSite(sitesPages, [moisCible], moisCible, catalogue) : null;
      const libelleTache = new Map(catalogue.map((t) => [t.key, `${t.numero}. ${t.libelle}`]));
      const parSite = new Map<string, typeof lignes>();
      for (const l of lignes) {
        if (!parSite.has(l.siteId)) parSite.set(l.siteId, []);
        parSite.get(l.siteId)!.push(l);
      }
      const jour = (d: Date | null) => (d ? new Date(d).toLocaleDateString('fr-FR') : '-');
      // « MNT-2026-00412 » ne tient pas dans la colonne et s'affichait
      // « MNT-202… », c'est-à-dire rien d'utile. Le numéro de fin, lui, suffit
      // à retrouver l'intervention dans l'application.
      const numero = (ref: string | null) => (ref ? ref.split('-').pop() || ref : '-');
      const nomTech = (t: { nom: string; prenom: string } | null) => (t ? `${t.prenom} ${t.nom}` : '-');

      for (const site of sitesPages) {
        const interventions = parSite.get(site.id) ?? [];
        const taches: PageSiteRapport['taches'] = [];
        // 1. Le DÛ contractuel du mois : réalisé ou non. C'est la ligne que le
        //    superviseur coche, et elle existe même sans intervention.
        const etat = duParSite?.get(site.id);
        if (etat) {
          for (const t of catalogue) {
            const statut = etat.statuts[t.key];
            if (statut !== 'OK' && statut !== 'NOK' && statut !== 'JUSTIFIE') continue;   // NA : hors équipement du site
            const faite = interventions.find((i) => i.tachePreventiveKey === t.key && !i.invalideeLe);
            const refusee = faite ? undefined : interventions.find((i) => i.tachePreventiveKey === t.key && i.invalideeLe);
            // FAITE seulement s'il y a une intervention DANS LE MOIS : le
            // moteur de conformité dit « OK » pour une tâche trimestrielle
            // faite le mois dernier - conforme, mais rien à facturer ici.
            const trace = faite ?? refusee ?? null;
            taches.push({
              libelle: libelleTache.get(t.key) ?? t.key,
              etat: faite ? 'FAITE' : refusee ? 'INVALIDEE' : statut === 'OK' ? 'A_JOUR' : statut === 'JUSTIFIE' ? 'JUSTIFIEE' : 'NON_FAITE',
              date: jour(trace?.dateFin ?? null),
              technicien: nomTech(trace?.technicien ?? null),
              duree: trace?.dureeMinutes != null ? `${trace.dureeMinutes} min` : '-',
              reference: numero(trace?.reference ?? null),
              agent: !!trace?.signatureAgentSecuritePath,
            });
          }
        }
        // 2. Le CURATIF et tout ce qui n'entre pas dans une case du contrat :
        //    facturable aussi, et invisible du calcul de conformité.
        for (const i of interventions) {
          if (i.tachePreventiveKey && etat && ['OK', 'NOK', 'JUSTIFIE'].includes(etat.statuts[i.tachePreventiveKey])) continue;
          taches.push({
            libelle: `${i.type === 'PREVENTIVE' ? 'Préventive' : 'Curative'} - ${i.equipement}`,
            etat: i.invalideeLe ? 'INVALIDEE' : 'HORS_CONTRAT',
            date: jour(i.dateFin),
            technicien: nomTech(i.technicien),
            duree: i.dureeMinutes != null ? `${i.dureeMinutes} min` : '-',
            reference: numero(i.reference),
            agent: !!i.signatureAgentSecuritePath,
          });
        }
        if (!taches.length && !interventions.length) continue;   // site sans dû ni activité

        const piecesSite = new Map<string, number>();
        for (const i of interventions) {
          if (i.invalideeLe) continue;   // pièces d'une intervention refusée : non facturables
          for (const pc of i.pieces) piecesSite.set(pc.nom, (piecesSite.get(pc.nom) ?? 0) + pc.quantite);
        }
        const invalidations = interventions
          .filter((i) => i.invalideeLe)
          .map((i) => `${i.reference ?? 'intervention'} du ${jour(i.dateFin)} : ${i.motifInvalidation ?? 'motif non précisé'}`);

        pagesSites.push({
          site: site.nom,
          releves: [],
          code: (site as { code?: string }).code ?? null,
          region: (site as { region?: string }).region ?? null,
          taches,
          pieces: [...piecesSite.entries()].map(([nom, q]) => `${q}× ${nom}`),
          invalidations,
          photos: [],
          totalPhotos: 0,
        });
      }

      // ── RELEVÉS ÉNERGIE du mois, agrégés par site. Ils permettent le
      //    contrôle croisé de la facturation carburant : des heures de marche
      //    sans litres consommés, ou l'inverse, se voient d'un coup d'œil.
      const idsValides = lignesValides.map((l) => l.id);
      if (idsValides.length) {
        const releves = await prisma.releveEnergie.findMany({
          where: { maintenanceId: { in: idsValides } },
          select: {
            siteId: true, source: true, dateReleve: true, indexHeuresGE: true, heuresFonctGE: true,
            volumeGasoilLitres: true, gasoilConsommeLitres: true, indexCompteur: true,
            consommationKwh: true, puissanceKva: true,
          },
          orderBy: { dateReleve: 'asc' },
        });
        const nb = (v: unknown) => (v == null ? null : Number(v));
        const somme = (liste: Array<number | null>) => {
          const valeurs = liste.filter((x): x is number => x != null);
          return valeurs.length ? valeurs.reduce((t, x) => t + x, 0) : null;
        };
        const dernier = <T>(liste: T[]) => (liste.length ? liste[liste.length - 1] : null);
        const fmt = (v: number | null, suffixe = '') => (v == null ? null : `${nombreFr(Math.round(v * 10) / 10)}${suffixe}`);

        for (const page of pagesSites) {
          const site = sitesPages.find((x) => x.nom === page.site);
          if (!site) continue;
          const duSite = releves.filter((r) => r.siteId === site.id);
          if (!duSite.length) continue;

          const ge = duSite.filter((r) => r.source === 'GE');
          if (ge.length) {
            const dernierGe = dernier(ge)!;
            const morceaux = [
              fmt(somme(ge.map((r) => nb(r.heuresFonctGE))), ' h de marche'),
              fmt(somme(ge.map((r) => nb(r.gasoilConsommeLitres))), ' L consommés'),
              fmt(nb(dernierGe.indexHeuresGE), ' h au compteur'),
              fmt(nb(dernierGe.volumeGasoilLitres), ' L en cuve'),
            ].filter(Boolean);
            if (morceaux.length) page.releves.push(`GE : ${morceaux.join(' · ')}`);
          }
          const ceet = duSite.filter((r) => r.source === 'CEET');
          if (ceet.length) {
            const morceaux = [
              fmt(somme(ceet.map((r) => nb(r.consommationKwh))), ' kWh'),
              fmt(nb(dernier(ceet)!.indexCompteur), ' au compteur'),
            ].filter(Boolean);
            if (morceaux.length) page.releves.push(`CEET : ${morceaux.join(' · ')}`);
          }
          const solaire = duSite.filter((r) => r.source === 'SOLAIRE');
          if (solaire.length) {
            const p = fmt(nb(dernier(solaire)!.puissanceKva), ' kVA');
            if (p) page.releves.push(`Solaire : ${p}`);
          }
        }
      }

      // ── PHOTOS, chargées par site et rééchantillonnées. Après travaux
      //    d'abord : c'est la preuve du travail fait. Puis les avant, pour
      //    l'état trouvé. Tri chronologique à l'intérieur de chaque phase.
      if (photosParSite > 0) {
        for (const page of pagesSites) {
          const site = sitesPages.find((x) => x.nom === page.site);
          const ids = (site ? parSite.get(site.id) ?? [] : []).filter((i) => !i.invalideeLe).map((i) => i.id);
          if (!ids.length) continue;
          const dates = new Map((site ? parSite.get(site.id) ?? [] : []).map((i) => [i.id, i.dateFin]));
          const cliches = await prisma.photo.findMany({
            where: { entityType: 'maintenance', entityId: { in: ids } },
            select: { minioKey: true, phase: true, entityId: true },
          });
          page.totalPhotos = cliches.length;
          // TOUR DE RÔLE entre interventions : une visite de début de mois ne
          // doit pas monopoliser la page et masquer celles qui ont suivi.
          // Dans chaque visite, l'APRÈS d'abord - c'est la preuve du travail.
          const files = ids.map((id) => {
            const dIntervention = cliches.filter((c) => c.entityId === id);
            return [...dIntervention.filter((c) => c.phase !== 'AVANT'), ...dIntervention.filter((c) => c.phase === 'AVANT')];
          });
          const tries: typeof cliches = [];
          for (let rang = 0; tries.length < cliches.length; rang++) {
            let ajoute = false;
            for (const file of files) {
              if (file[rang]) { tries.push(file[rang]); ajoute = true; }
            }
            if (!ajoute) break;
          }
          // Chargées par paquets : l'attente réseau se recouvre, et la version
          // allégée est mise en cache pour les éditions suivantes.
          const retenues = tries.slice(0, photosParSite);
          for (let i = 0; i < retenues.length; i += 4) {
            const paquet = await Promise.all(retenues.slice(i, i + 4).map(async (ph) => {
              const buffer = await photoAllegee(ph.minioKey);
              return buffer
                ? { buffer, legende: `${jour(dates.get(ph.entityId) ?? null)} · ${ph.phase === 'AVANT' ? 'Avant' : 'Après'}` }
                : null;
            }));
            page.photos.push(...(paquet.filter(Boolean) as PageSiteRapport['photos']));
          }
        }
      }
    }

    const lotDoc = await prisma.lot.findUnique({ where: { id: lot_id }, select: { code: true, nom: true } });

    const MOIS_FR = ['', 'janvier', 'février', 'mars', 'avril', 'mai', 'juin',
      'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
    const libellePeriode = moisCible
      ? `${MOIS_FR[Number(moisCible.slice(5))]} ${moisCible.slice(0, 4)}`
      : (du || au
        ? `du ${du ? new Date(du).toLocaleDateString('fr-FR') : "l'origine"} au ${au ? new Date(au).toLocaleDateString('fr-FR') : "aujourd'hui"}`
        : 'toutes périodes');
    const perimetreLibelle = [
      // Le prestataire est NOMMÉ quand il n'y en a qu'un — c'est l'information
      // que cherche le lecteur, « prestataire sélectionné » ne dit rien.
      prestataireGarde ? prestataireGarde.nom : (idsPrestataires.size > 1 ? `${idsPrestataires.size} prestataires` : null),
      // Le lot est NOMMÉ : il définit le périmètre du document, « lot
      // sélectionné » n'apprenait rien à celui qui le reçoit.
      // Le nom n'est ajouté que s'il APPREND quelque chose : beaucoup de lots
      // portent leur code comme nom, et « lot LOME7 - LOME7 » ne dit rien de
      // plus que « lot LOME7 ».
      lotDoc
        ? `lot ${lotDoc.code}${lotDoc.nom && lotDoc.nom.trim().toLowerCase() !== lotDoc.code.trim().toLowerCase() ? ` - ${lotDoc.nom}` : ''}`
        : null,
      site_id ? 'site sélectionné' : null,
      restreint ? 'périmètre du compte' : null,
    ].filter(Boolean).join(' · ') || 'tout le parc';

    const minutes = lignesValides.reduce((t, l) => t + (l.dureeMinutes ?? 0), 0);
    const synthese: RecueilSynthese = {
      periode: libellePeriode,
      perimetre: perimetreLibelle,
      nb: lignesValides.length,
      preventives: lignesValides.filter((l) => l.type === 'PREVENTIVE').length,
      curatives: lignesValides.filter((l) => l.type !== 'PREVENTIVE').length,
      // Le chiffre annonce ce que le document CONTIENT : une page par site du
      // lot, visité ou non - un site sans intervention est précisément ce que
      // le validateur doit voir.
      sites: pagesSites.length,
      heures: Math.round(minutes / 60),
      // Le client est celui de la fiche de validation contractuelle : même
      // source (CLIENT_NOM), pour que les deux documents se répondent.
      client: process.env.CLIENT_NOM || 'Moov Africa Togo',
      // Référence d'émission : un dossier remis doit pouvoir être cité.
      reference: `RMA-${moisCible ?? new Date().toISOString().slice(0, 7)}-${Date.now().toString(36).slice(-4).toUpperCase()}`,
      incidents,
      pieces,
      manquantes,
      justifiees,
      moisComplet: !!moisCible,
    };
    const pdf = await generateMaintenancesRecueilPdf({
      titre: solaire ? "Rapport mensuel d'activité - solaire" : "Rapport mensuel d'activité",
      sitesPages: pagesSites,
      prestataire: prestataireGarde,
      // Même marque client que la fiche de validation : les deux documents
      // partent ensemble.
      clientLogo: (await logoClient()).logo?.buffer ?? null,
      ...synthese,
    });
    // Journalisé seulement quand un UTILISATEUR l'a demandé : l'archivage
    // mensuel du serveur a sa propre trace (table des rapports archivés).
    if (userId) {
      await auditLog(userId, 'EXPORT', 'maintenances', undefined,
        { rapport: 'rapport_activite_mensuel', nb: lignesValides.length, du, au, lot_id, prestataire_id,
          prestataires: idsPrestataires.size, logo: !!prestataireGarde?.logo,
          mois: moisCible, sitesEnDefaut: manquantes.length,
          incidents: incidents.length, incidentsOuverts: incidents.filter((i) => !i.clos).length,
          pieces: pieces.reduce((t, p) => t + p.quantite, 0) });
    }
    // Le NOM porte le prestataire, le lot et la période : ces documents
    // s'accumulent dans un dossier de téléchargement et partent en pièce
    // jointe. Sans ces trois-là, deux rapports du même mois s'écrasent, et
    // celui qu'on retrouve six mois plus tard ne dit plus de qui il parle.
    const morceau = (v: string) => v.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '');
    const nomFichier = [
      'rapport-activite',
      solaire ? 'solaire' : null,
      morceau(prestataireGarde?.nom ?? 'prestataire'),
      morceau(lotDoc?.code ?? 'lot'),
      moisCible ?? `${du || 'origine'}_${au || 'ce-jour'}`,
    ].filter(Boolean).join('-');
    return {
      pdf,
      nomFichier: `${nomFichier}.pdf`,
      nb: lignesValides.length,
      periode: libellePeriode,
      reference: synthese.reference,
      prestataire: prestataireGarde?.nom ?? 'Prestataire',
      sites: pagesSites.length,
    };
}

/** Téléchargement du rapport mensuel d'activité (PDF). */
export async function exportRapportsMaintenances(req: Request, res: Response, next: NextFunction) {
  try {
    const { pdf, nomFichier } = await construireRapportActivite(req.user!.id, req.query as Record<string, string>);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${nomFichier}"`);
    res.send(pdf);
  } catch (err) { next(err); }
}

const EMAIL_VALIDE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * ENVOI du rapport mensuel d'activité aux superviseurs, avec la fiche de
 * validation en pièce jointe SÉPARÉE.
 *
 * Deux fichiers, pas un document fusionné : la fiche se signe et se classe à
 * part, et le rapport sert à la vérifier. Les joindre ensemble obligerait le
 * destinataire à découper un PDF pour archiver la pièce contractuelle.
 *
 * Le mois entier est exigé : c'est une validation de FACTURATION, et le dû
 * contractuel se compte par mois.
 */
export async function envoyerRapportActivite(req: Request, res: Response, next: NextFunction) {
  try {
    const { mois, lot_id, prestataire_id, type, contrat, destinataires, message } = req.body as {
      mois?: string; lot_id?: string; prestataire_id?: string; type?: string; contrat?: string;
      destinataires?: string[]; message?: string;
    };
    if (!/^\d{4}-\d{2}$/.test(mois ?? '')) throw new AppError('Mois invalide (format AAAA-MM).', 422);
    const liste = (destinataires ?? []).map((d) => String(d).trim()).filter(Boolean);
    if (!liste.length) throw new AppError('Indiquez au moins un destinataire.', 422);
    if (liste.length > 10) throw new AppError('Dix destinataires au maximum par envoi.', 422);
    const invalide = liste.find((d) => !EMAIL_VALIDE.test(d));
    if (invalide) throw new AppError(`Adresse e-mail invalide : ${invalide}`, 422);

    // Le rapport EST celui du téléchargement : mêmes contrôles (prestataire et
    // lot obligatoires, périmètre du compte), même document.
    const rapport = await construireRapportActivite(req.user!.id, {
      mois: mois!, lot_id: lot_id ?? '', prestataire_id: prestataire_id ?? '', type: type ?? '',
      contrat: contrat ?? '',
    });

    const an = Number(mois!.slice(0, 4));
    const mo = Number(mois!.slice(5));
    const { genererFicheValidation } = await import('./taches.controller');
    // La fiche suit le MÊME contrat que le rapport : une fiche passive jointe
    // à un rapport solaire ferait signer le mauvais périmètre.
    const fiche = await genererFicheValidation(prestataire_id!, lot_id ?? null, an, mo, {
      format: 'pdf', contrat: contrat === 'SOLAIRE' ? 'SOLAIRE' : 'PASSIF',
    });

    // ── PIÈCE JOINTE OU LIEN. Un rapport de quarante sites avec photos pèse
    //    une dizaine de mégaoctets ; encodé pour l'e-mail, il en fait treize et
    //    la plupart des relais le refusent - parfois APRÈS avoir accepté la
    //    connexion, si bien que rien n'arrive et que personne n'est prévenu.
    //    Au-delà du seuil, le rapport part donc en LIEN signé et la fiche, qui
    //    est légère, reste en pièce jointe.
    //
    //    Le lien vaut 6 jours : le ménage nocturne efface les objets non
    //    référencés au bout de 7, l'un ne survit donc jamais à l'autre.
    const seuilMo = Math.max(1, getNum('rapport.tailleMaxPieceJointeMo', 5));
    const parLien = rapport.pdf.length > seuilMo * 1024 * 1024;
    let lienRapport: string | null = null;
    if (parLien) {
      const stocke = await uploadBuffer(rapport.pdf, rapport.nomFichier, 'application/pdf', 'rapports');
      lienRapport = `${env.APP_URL}/api/v1/files/${stocke.key.split('/').map(encodeURIComponent).join('/')}?t=${signerCle(stocke.key, 6 * 24 * 3600)}`;
    }
    const tailleMo = (o: number) => (o / (1024 * 1024)).toFixed(1).replace('.', ',');

    const client = process.env.CLIENT_NOM || 'Moov Africa Togo';
    const sujet = `${client} - Rapport d'activité ${rapport.periode} - ${rapport.prestataire}`;
    const corps = `
  <div style="font-family:Segoe UI,Arial,sans-serif;max-width:620px;margin:0 auto;color:#222;">
    <div style="background:#1B3F6B;color:#fff;padding:16px 20px;border-radius:8px 8px 0 0;">
      <p style="margin:0;font-size:17px;font-weight:700;">Rapport d'activité - ${rapport.periode}</p>
      <p style="margin:4px 0 0;font-size:13px;color:#cdd9e8;">${rapport.prestataire} · réf. ${rapport.reference}</p>
    </div>
    <div style="background:#f7f9fc;border:1px solid #e3e8ef;border-top:0;padding:16px 20px 20px;border-radius:0 0 8px 8px;">
      <p style="margin:0 0 10px;font-size:14px;">
        ${rapport.nb} intervention(s) terminée(s) sur la période. Deux pièces jointes :
      </p>
      <ul style="margin:0 0 12px;padding-left:18px;font-size:13px;color:#333;">
        <li><b>Rapport d'activité</b> : une page par site - tâches du mois, relevés, photos.
        ${parLien
          ? `Trop volumineux pour une pièce jointe (${tailleMo(rapport.pdf.length)} Mo) : `
            + `<a href="${lienRapport}" style="color:#1B3F6B;font-weight:700;">télécharger le rapport</a> `
            + '(lien valable 6 jours).'
          : 'En pièce jointe.'}</li>
        <li><b>Fiche de validation</b> : les travaux contractuels du mois, à signer. En pièce jointe.</li>
      </ul>
      ${message ? `<p style="margin:0 0 12px;font-size:13px;white-space:pre-line;">${String(message).slice(0, 1000).replace(/</g, '&lt;')}</p>` : ''}
      <p style="margin:12px 0 0;font-size:11px;color:#8a94a0;">Envoyé depuis E&amp;M OpS.</p>
    </div>
  </div>`;

    const envoi = await envoyerEmail({
      to: liste,
      subject: sujet,
      html: corps,
      attachments: [
        ...(parLien ? [] : [{ filename: rapport.nomFichier, content: rapport.pdf, contentType: 'application/pdf' }]),
        { filename: fiche.nomFichier, content: fiche.buffer, contentType: 'application/pdf' },
      ],
    });
    if (!envoi.ok) {
      // Ne JAMAIS répondre « envoyé » quand rien n'est parti : le superviseur
      // attendrait un document qui n'arrivera pas. On rend le motif du relais
      // tel quel - c'est lui qui explique le refus (expéditeur non autorisé,
      // boîte inconnue, quota).
      throw new AppError(
        envoi.erreur
          ? `La messagerie a refusé l'envoi : ${envoi.erreur}`
          : "Envoi impossible : la messagerie n'est pas configurée sur le serveur.",
        503,
      );
    }

    await auditLog(req.user!.id, 'EXPORT', 'maintenances', undefined,
      { rapport: 'rapport_activite_mensuel', envoi: 'email', destinataires: liste, mois, lot_id, prestataire_id,
        nb: rapport.nb, reference: rapport.reference,
        // Ce que la messagerie a réellement accepté : c'est cette trace qui
        // permet de trancher « pas reçu » entre le relais et le destinataire.
        acceptes: envoi.acceptes, refuses: envoi.refuses, reponseSmtp: envoi.reponse,
        rapportParLien: parLien,
        tailles: { rapport: rapport.pdf.length, fiche: fiche.buffer.length } }, req);

    res.json({
      success: true,
      data: {
        destinataires: liste,
        // L'écran annonce ce qui est ACCEPTÉ, pas ce qui est demandé : un
        // destinataire refusé par le relais ne doit pas être compté comme servi.
        acceptes: envoi.acceptes,
        refuses: envoi.refuses,
        reference: rapport.reference,
        // `lien: true` = envoyé par lien plutôt qu'en pièce jointe : l'écran
        // doit le dire, sinon l'expéditeur croit avoir joint le document.
        pieces: [
          { nom: rapport.nomFichier, octets: rapport.pdf.length, lien: parLien },
          { nom: fiche.nomFichier, octets: fiche.buffer.length, lien: false },
        ],
      },
    });
  } catch (err) { next(err); }
}

export async function getMaintenancePdf(req: Request, res: Response, next: NextFunction) {
  try {
    const cible = await prisma.maintenance.findUnique({ where: { id: req.params.id }, select: { siteId: true } });
    if (!cible) throw new AppError('Maintenance introuvable', 404);
    // Cloisonnement : ce PDF (rapport d'intervention complet) était accessible
    // par id sans contrôle de périmètre, contrairement à getMaintenanceById.
    await assertSiteInPerimetre(req.user!.id, cible.siteId);

    const pdf = await genererPdfMaintenanceComplet(req.params.id);
    if (!pdf) throw new AppError('Maintenance introuvable', 404);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="maintenance-${req.params.id.slice(0, 8)}.pdf"`);
    res.send(pdf);
  } catch (err) { next(err); }
}

/** Planning hebdomadaire des maintenances (calendrier). */
export async function getPlanning(req: Request, res: Response, next: NextFunction) {
  try {
    const { semaine, region } = req.query as Record<string, string>;
    const ref = semaine ? parseISO(semaine) : new Date();
    const debut = startOfWeek(ref, { weekStartsOn: 1 });
    const fin = endOfWeek(ref, { weekStartsOn: 1 });

    const perimetre = await sitePerimetre(req.user!.id);
    const maintenances = await prisma.maintenance.findMany({
      where: {
        datePlanifiee: { gte: debut, lte: fin },
        ...((region || isRestreint(perimetre)) ? { site: { ...(region ? { region } : {}), ...perimetre } } : {}),
        // Même cloisonnement par contrat que la liste.
        ...(isRestreint(perimetre) ? { AND: [await contratMaintenancePerimetre(req.user!.id)] } : {}),
      },
      orderBy: { datePlanifiee: 'asc' },
      include: {
        site: { select: { nom: true, code: true, region: true } },
        technicien: { select: { nom: true, prenom: true } },
      },
    });

    res.json({ success: true, data: { debut, fin, maintenances } });
  } catch (err) { next(err); }
}

/**
 * Filtre de période de la liste et de l'export : `date_debut` / `date_fin`
 * (AAAA-MM-JJ, bornes INCLUSES - « jusqu'au 31 » comprend le 31, l'ancien
 * filtre s'arrêtait à minuit et perdait la journée), sur la date PLANIFIÉE
 * (défaut) ou la date de RÉALISATION (`date_champ=realisation` : la clôture).
 */
export function filtrePeriodeMaintenance(q: Record<string, string>): Record<string, unknown> {
  const jour = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00.000Z`) : null);
  const du = jour(q.date_debut);
  const au = jour(q.date_fin);
  if (!du && !au) return {};
  const champ = q.date_champ === 'realisation' ? 'dateFin' : 'datePlanifiee';
  return {
    [champ]: {
      ...(du ? { gte: du } : {}),
      ...(au ? { lt: new Date(au.getTime() + 86_400_000) } : {}),
    },
  };
}

export async function exportMaintenances(req: Request, res: Response, next: NextFunction) {
  try {
    const { type, statut, site_id, zone_id, prestataire_id, search } = req.query as Record<string, string>;
    const where: Record<string, unknown> = filtrePeriodeMaintenance(req.query as Record<string, string>);
    if (prestataire_id) where.prestataireId = prestataire_id;
    if (search) where.OR = filtreRecherche(search);
    if (type) where.type = type;
    if (statut) where.statut = statut;
    if (site_id) where.siteId = site_id;
    if (zone_id) where.site = filtreZone(zone_id);
    const perimetreExp = await sitePerimetre(req.user!.id);
    if (isRestreint(perimetreExp)) {
      where.site = { ...(where.site as object ?? {}), ...perimetreExp };
      where.AND = [...((where.AND as unknown[]) ?? []), await contratMaintenancePerimetre(req.user!.id)];
    }

    const rows = await prisma.maintenance.findMany({
      where,
      take: EXPORT_MAX,
      orderBy: { datePlanifiee: 'desc' },
      include: {
        site: { select: { code: true, nom: true, region: true } },
        technicien: { select: { nom: true, prenom: true } },
        prestataire: { select: { nom: true } },
      },
    });

    await auditLog(req.user!.id, 'EXPORT', 'maintenances', undefined, { count: rows.length }, req);
    await sendTabular(res, req.params.format, 'maintenances', 'Maintenances', [{
      name: 'Maintenances',
      columns: [
        { header: 'Site', key: 'site', width: 18 },
        { header: 'Type', key: 'type', width: 12 },
        { header: 'Catégorie', key: 'categorie', width: 14 },
        { header: 'Équipement', key: 'equipement', width: 22 },
        { header: 'Statut', key: 'statut', width: 12 },
        { header: 'Technicien', key: 'technicien', width: 20 },
        { header: 'Planifiée', key: 'datePlanifiee', width: 18 },
        { header: 'Durée (min)', key: 'duree', width: 12 },
        { header: 'Référence', key: 'reference', width: 18 },
        { header: 'Prestataire', key: 'prestataire', width: 20 },
        { header: 'Région', key: 'region', width: 14 },
        { header: 'Début réel', key: 'dateDebut', width: 18 },
        { header: 'Fin réelle', key: 'dateFin', width: 18 },
      ],
      rows: rows.map((m) => ({
        reference: m.reference ?? '',
        prestataire: m.prestataire?.nom ?? '',
        region: m.site?.region ?? '',
        dateDebut: m.dateDebut ? m.dateDebut.toLocaleString('fr-FR') : '',
        dateFin: m.dateFin ? m.dateFin.toLocaleString('fr-FR') : '',
        site: m.site?.nom ?? '',
        type: libelle(L_TYPE_MAINTENANCE, m.type),
        categorie: libelle(L_CATEGORIE_EQUIPEMENT, m.categorie),
        equipement: m.equipement,
        statut: libelle(L_STATUT_MAINTENANCE, m.statut),
        technicien: m.technicien ? `${m.technicien.prenom} ${m.technicien.nom}` : '',
        datePlanifiee: m.datePlanifiee.toLocaleString('fr-FR'),
        duree: m.dureeMinutes ?? '',
      })),
    }]);
  } catch (err) { next(err); }
}

/**
 * Bon de mouvement PDF (traçabilité pose/dépose/déplacement d'un actif),
 * signable. Disponible pour une maintenance de cycle de vie (natureTravaux
 * ≠ ENTRETIEN). Charge l'actif, les sites et la signature du technicien.
 */
export async function getBonMouvementPdf(req: Request, res: Response, next: NextFunction) {
  try {
    const m = await prisma.maintenance.findUnique({
      where: { id: req.params.id },
      include: {
        site: { select: { nom: true, code: true } },
        technicien: { select: { nom: true, prenom: true } },
        prestataire: { select: { nom: true } },
      },
    });
    if (!m) throw new AppError('Maintenance introuvable', 404);
    // Cloisonnement : ce bon de mouvement embarque la signature manuscrite du
    // technicien — jamais lisible hors périmètre.
    await assertSiteInPerimetre(req.user!.id, m.siteId);
    if (!m.natureTravaux || m.natureTravaux === 'ENTRETIEN' || !m.actifId) {
      throw new AppError('Cette intervention n’est pas un mouvement d’actif.', 400);
    }

    // Détails de l'actif déplacé (GE ou équipement).
    const isGE = m.actifType === 'GE';
    const ge = isGE ? await prisma.groupeElectrogene.findUnique({ where: { id: m.actifId } }) : null;
    const eq = !isGE ? await prisma.equipementActif.findUnique({ where: { id: m.actifId } }) : null;
    const actif = ge
      ? { type: 'GE', designation: `GE ${Math.round(Number(ge.puissanceKva))} kVA`, numeroSerie: ge.numeroSerie, marque: ge.marque, caracteristique: `${Math.round(Number(ge.puissanceKva))} kVA` }
      : {
          type: eq?.categorie ?? m.actifType ?? 'Actif',
          designation: eq?.libelle ?? eq?.categorie ?? 'Actif',
          numeroSerie: eq?.numeroSerie ?? null, marque: null,
          caracteristique: eq?.valeur != null ? `${Number(eq.valeur)} ${eq.unite ?? ''}`.trim() : null,
        };

    // Site d'origine (déplacement/désinstallation) et de destination (installation/déplacement).
    const siteSource = m.siteSourceId
      ? await prisma.site.findUnique({ where: { id: m.siteSourceId }, select: { nom: true, code: true } })
      : null;
    const siteOrigine = m.natureTravaux === 'DEPLACEMENT' ? siteSource : m.natureTravaux === 'DESINSTALLATION' ? m.site : null;
    const siteDestination = m.natureTravaux === 'DESINSTALLATION' ? null : m.site;

    // Signature du technicien (best-effort — le bon reste imprimable sans).
    let signatureBuf: Buffer | null = null;
    if (m.signaturePath) {
      try { signatureBuf = await getObjectBuffer(m.signaturePath); } catch { /* signature indisponible */ }
    }

    const pdf = await generateBonMouvementPdf({
      id: m.id,
      nature: m.natureTravaux,
      dateMouvement: m.dateFin ?? m.dateDebut ?? m.datePlanifiee,
      actif,
      siteOrigine,
      siteDestination,
      technicien: m.technicien,
      prestataire: m.prestataire,
      observations: m.observations,
      signatures: signatureBuf ? [{ label: 'Technicien', nom: m.technicien ? `${m.technicien.prenom} ${m.technicien.nom}` : null, image: signatureBuf }] : [],
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="bon-mouvement-${m.id.slice(0, 8)}.pdf"`);
    res.send(pdf);
  } catch (err) { next(err); }
}
