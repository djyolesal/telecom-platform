import { Request, Response, NextFunction } from 'express';
import { sitePerimetre, isRestreint, assertSiteInPerimetre } from '../utils/perimetre';
import { parseISO } from 'date-fns';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../utils/AppError';
import { configCuveDuSite, litresPourHauteur } from '../services/cuve.service';
import { dateBornee } from '../utils/dates';
import { assertOnSite } from '../utils/geofence';
import { notifierIncidentCoupure, rendreTemplate } from '../services/sms.service';
import { memeChauffeur } from '../utils/referentielTransport';
import { resoudreChauffeur } from '../services/referentielTransport.service';
import { soldeMouvementsSite } from '../services/mouvementsCarburant.service';
import { verrouSiteCarburant } from '../services/verrou.service';
import { idempotencyKey, memeAuteur } from '../utils/idempotency';
import { pick } from '../utils/pick';
import { paginate } from '../utils/paginator';
import { auditLog } from '../services/audit.service';
import { sendTabular, EXPORT_MAX } from '../utils/exporter';
import { clearMemo } from '../utils/memo';
import { expectedGasoilGE, analyseGasoilCoherence, analyseLivraison } from '../utils/energy';
import { genererReference } from '../services/reference.service';
import { getNum } from '../services/settings.service';
import { publicFileUrl, getObjectBuffer } from '../services/storage.service';
import { verifierDepotage, traceConfirmation, enregistrerAnomalies } from '../services/vraisemblance.service';
import { generateDepotagePdf } from '../services/pdf.service';
import { logger } from '../utils/logger';
import { io } from '../server';

/**
 * Dérive volume livré et stock après dépotage à partir des jauges.
 * Nouveau modèle : le terrain saisit la jauge AVANT et APRÈS → le volume livré est
 * déduit (stockApres − stockAvant). Repli (anciens clients) : volumeLitres direct.
 */
function deriveVolume(data: Record<string, any>) {
  const stockAvant = data.stockAvantLitres != null ? Number(data.stockAvantLitres) : null;
  const stockApresIn = data.stockApresLitres != null ? Number(data.stockApresLitres) : null;

  let volume: number;
  if (stockAvant != null && stockApresIn != null) {
    volume = Math.max(0, stockApresIn - stockAvant); // dérivé de la jauge
  } else {
    volume = Number(data.volumeLitres) || 0; // repli ancien client
  }

  const stockApres = stockApresIn != null ? stockApresIn : stockAvant != null ? stockAvant + volume : null;

  return { volume, stockAvant, stockApres };
}

/** Heures GE valides rattachées à des groupes du site (anti-corruption croisée). */
function parseHeuresGE(raw: unknown, siteGroupeIds: Set<string>) {
  if (!Array.isArray(raw)) return [] as { groupeId: string; indexHeuresGE: number }[];
  return raw
    .map((h: any) => ({
      groupeId: h?.groupeId != null ? String(h.groupeId) : '',
      indexHeuresGE: Number(h?.indexHeuresGE),
    }))
    .filter((h) => h.groupeId && siteGroupeIds.has(h.groupeId) && Number.isFinite(h.indexHeuresGE) && h.indexHeuresGE >= 0);
}

/**
 * Réconciliation carburant au dépotage : compare le volume jauge à l'annoncé (BL)
 * et la baisse de cuve depuis le dépotage précédent au gasoil attendu (heures × kVA).
 */
async function reconcileDepotage(opts: {
  siteId: string;
  stockAvant: number | null;
  volumeReel: number;
  volumeAnnonce: number | null;
  heuresGE: { groupeId: string; indexHeuresGE: number }[];
  groupes: { id: string; puissanceKva: any; statut: string }[];
  // À l'ÉDITION : exclure le dépotage courant de la recherche du « précédent »
  // (sinon il se compare à lui-même).
  excludeId?: string;
}, db: Prisma.TransactionClient | typeof prisma = prisma) {
  const { siteId, stockAvant, volumeReel, volumeAnnonce, heuresGE, groupes, excludeId } = opts;
  const seuilLivPct = getNum('carburant.seuilEcartLivraisonPct', 5);
  const seuilConsoPct = getNum('maintenance.seuilEcartGasoilPct', 25);

  // Écart de livraison : jauge réelle vs annoncé (BL/bordereau).
  const ecartLivraisonLitres = volumeAnnonce != null ? Math.round((volumeReel - volumeAnnonce) * 100) / 100 : null;
  const analyseLiv = analyseLivraison({ volumeReel, volumeAnnonce, seuilPct: seuilLivPct });

  // Écart de conso : baisse de cuve depuis le dépotage précédent vs gasoil attendu.
  const prev = await db.depotage.findFirst({
    where: { siteId, stockApresLitres: { not: null }, ...(excludeId ? { id: { not: excludeId } } : {}) },
    orderBy: { dateDepotage: 'desc' },
    include: { heuresGE: true },
  });

  let attendu = 0;
  let hasHeures = false;
  if (prev) {
    for (const cur of heuresGE) {
      const g = groupes.find((x) => x.id === cur.groupeId);
      const prevH = prev.heuresGE.find((h) => h.groupeId === cur.groupeId);
      if (!g || !prevH) continue;
      const delta = cur.indexHeuresGE - Number(prevH.indexHeuresGE);
      if (delta > 0) {
        attendu += expectedGasoilGE(Number(g.puissanceKva), g.statut, delta);
        hasHeures = true;
      }
    }
  }

  // La baisse de cuve entre deux dépotages n'est de la CONSOMMATION que si rien
  // d'autre n'en est sorti. Une purge ou un transfert intercalé faisait basculer
  // l'écart en surconsommation — donc en signal de vol — sur un site dont le
  // carburant avait simplement été déplacé. On retire ce solde de la baisse.
  const soldeMvts = prev && stockAvant != null
    ? await soldeMouvementsSite(siteId, prev.dateDepotage, new Date(), db)
    : 0;
  const consomme = prev && stockAvant != null
    ? Number(prev.stockApresLitres) - stockAvant + soldeMvts
    : null;
  const ecartConsoLitres = consomme != null && hasHeures ? Math.round((consomme - attendu) * 100) / 100 : null;
  const analyseConso = analyseGasoilCoherence({ consomme, attendu, hasHeures, seuilPct: seuilConsoPct });

  const analyseDepotage = [analyseLiv, analyseConso].filter(Boolean).join('\n') || null;

  return {
    volumeAnnonceLitres: volumeAnnonce,
    gasoilAttenduLitres: hasHeures ? Math.round(attendu * 100) / 100 : null,
    ecartConsoLitres,
    ecartLivraisonLitres,
    analyseDepotage,
  };
}

/**
 * Recalcule l'état d'une ligne de plan de livraison à partir des dépotages réels
 * qui lui sont rattachés. Règle métier : une livraison atteignant au moins
 * `carburant.seuilLivraisonMinPct` % du prévu (défaut 5 %) marque la ligne LIVRE,
 * même si le volume n'atteint pas le prévu — l'éventuel manquant (prévu − livré)
 * reste comptabilisé par le rapport des manquants (calcul par volume, indépendant
 * du statut). En deçà du seuil (goutte / jauge erronée), la ligne reste PREVU.
 */
/**
 * Trois états : au-delà de (100 − seuil) % du prévu → LIVRE (complet, tolérance) ;
 * au-dessus du seuil mais en-deçà → PARTIEL (reste proposé au mobile pour un 2e
 * passage) ; livraison négligeable → PREVU. Le manquant (prévu − livré) reste
 * comptabilisé par volume indépendamment du statut.
 */
export function statutLigneAttendu(prevu: number, livre: number, seuilPct: number): 'PREVU' | 'PARTIEL' | 'LIVRE' {
  if (livre <= 0) return 'PREVU';
  if (prevu <= 0 || livre >= prevu * (1 - seuilPct / 100)) return 'LIVRE';
  if (livre >= prevu * (seuilPct / 100)) return 'PARTIEL';
  return 'PREVU';
}

export async function syncLigneLivraison(
  ligneLivraisonId: string | null | undefined,
  db: Prisma.TransactionClient | typeof prisma = prisma
) {
  if (!ligneLivraisonId) return;
  const ligne = await db.ligneLivraison.findUnique({
    where: { id: ligneLivraisonId },
    include: { depotages: { select: { volumeLitres: true } } },
  });
  if (!ligne) return;
  const livre = ligne.depotages.reduce((s, d) => s + Number(d.volumeLitres), 0);
  const statut = statutLigneAttendu(Number(ligne.volumePrevuLitres), livre, getNum('carburant.seuilLivraisonMinPct', 5));
  await db.ligneLivraison.update({
    where: { id: ligne.id },
    data: { volumeLivreLitres: livre, statut },
  });
  await syncStatutBonLivraison(ligne.bonLivraisonId, db);
}

/**
 * Fait avancer le statut du BON DE LIVRAISON à partir de l'état de ses lignes.
 *
 * Ce statut n'était piloté par RIEN : seule une saisie manuelle dans la fenêtre
 * « Entête » pouvait le changer. Un camion entièrement livré restait donc
 * affiché « PLANIFIÉ » — le transporteur croyait avoir du travail, et le
 * pilotage ne pouvait pas distinguer un chargement soldé d'un chargement en
 * cours. Règle : pas de plan → PLANIFIE ; plan posé, livraison entamée ou non →
 * CHARGE ; toutes les lignes soldées (LIVRE/ANNULE) → LIVRE.
 *
 * ANNULE n'est jamais posé ni levé ici : c'est une décision humaine, protégée
 * par ailleurs (motif obligatoire, refus si des dépotages existent).
 */
export async function syncStatutBonLivraison(
  bonLivraisonId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma
) {
  const bl = await db.bonLivraison.findUnique({
    where: { id: bonLivraisonId },
    select: { id: true, statut: true, isBrouillon: true, lignes: { select: { statut: true } } },
  });
  // Un brouillon n'est pas un chargement réel : on ne lui invente pas d'avancement.
  if (!bl || bl.statut === 'ANNULE' || bl.isBrouillon) return;

  const lignes = bl.lignes;
  let statut: 'PLANIFIE' | 'CHARGE' | 'LIVRE';
  if (!lignes.length) statut = 'PLANIFIE';
  else if (lignes.every((l) => l.statut === 'LIVRE' || l.statut === 'ANNULE')) statut = 'LIVRE';
  else statut = 'CHARGE';

  if (statut !== bl.statut) {
    await db.bonLivraison.update({ where: { id: bl.id }, data: { statut } });
  }
  return statut;
}

export async function getDepotages(req: Request, res: Response, next: NextFunction) {
  try {
    const { site_id, fournisseur, search, date_debut, date_fin, page = '1', limit = '20' } =
      req.query as Record<string, string>;

    const where: Record<string, unknown> = {};
    if (site_id) where.siteId = site_id;
    // `fournisseur` reste accepté (liens et signets existants) ; la recherche de
    // l'écran passe désormais par `search`.
    if (fournisseur) where.fournisseur = { contains: fournisseur, mode: 'insensitive' };
    // RECHERCHE LARGE : on ne cherchait que le fournisseur, alors que le champ
    // s'ouvre au-dessus d'un tableau où le SITE est la première colonne lue.
    // Taper un nom de site ne rendait rien, et la recherche passait pour
    // inopérante. On cherche ce que l'écran montre.
    if (search?.trim()) {
      const q = search.trim();
      const contient = { contains: q, mode: 'insensitive' as const };
      where.OR = [
        { reference: contient },
        { fournisseur: contient },
        { numeroBonLivraison: contient },
        { site: { nom: contient } },
        { site: { code: contient } },
      ];
    }
    const perimetre = await sitePerimetre(req.user!.id);
    if (isRestreint(perimetre)) where.site = perimetre;
    if (date_debut || date_fin) {
      where.dateDepotage = {
        ...(date_debut ? { gte: parseISO(date_debut) } : {}),
        ...(date_fin ? { lte: parseISO(date_fin) } : {}),
      };
    }

    const { data, meta } = await paginate(
      prisma.depotage,
      {
        where,
        orderBy: [{ dateDepotage: 'desc' }, { id: 'asc' }],
        include: {
          site: { select: { nom: true, code: true, region: true } },
          technicien: { select: { nom: true, prenom: true } },
        },
      },
      { page: parseInt(page), limit: parseInt(limit) }
    );

    // Nombre de photos par dépotage (table polymorphe → groupBy, pas de N+1).
    const ids = (data as { id: string }[]).map((d) => d.id);
    const counts = ids.length
      ? await prisma.photo.groupBy({ by: ['entityId'], where: { entityType: 'depotage', entityId: { in: ids } }, _count: { _all: true } })
      : [];
    const countMap = new Map(counts.map((c) => [c.entityId, c._count._all]));
    const enriched = (data as { id: string }[]).map((d) => ({ ...d, photoCount: countMap.get(d.id) ?? 0 }));

    res.json({ success: true, data: enriched, meta });
  } catch (err) { next(err); }
}

export async function getDepotageById(req: Request, res: Response, next: NextFunction) {
  try {
    const depotage = await prisma.depotage.findUnique({
      where: { id: req.params.id },
      include: {
        site: true,
        technicien: { select: { nom: true, prenom: true } },
        heuresGE: { include: { groupe: { select: { numero: true, puissanceKva: true, statut: true } } } },
      },
    });
    if (!depotage) throw new AppError('Dépotage introuvable', 404);
    await assertSiteInPerimetre(req.user!.id, depotage.siteId);
    // Photos rattachées (modèle générique entityType/entityId) → URL recalculée depuis MinIO.
    const photos = await prisma.photo.findMany({
      where: { entityType: 'depotage', entityId: depotage.id },
      orderBy: { createdAt: 'asc' },
    });
    const data = {
      ...depotage,
      photos: photos.map((p) => ({ ...p, url: p.minioKey ? publicFileUrl(p.minioKey) : p.url })),
      // Validation tripartite visible sur la fiche (même logique que le PDF) :
      // chaque emplacement attendu sort, signé ou non (url null → « manquante »).
      signatures: [
        {
          label: 'Chauffeur',
          nom: depotage.nomChauffeur ?? null,
          url: depotage.signatureChauffeurPath ? publicFileUrl(depotage.signatureChauffeurPath) : null,
        },
        ...(depotage.agentPresent === true || depotage.nomAgentSecurite || depotage.signatureAgentSecuritePath
          ? [{
              label: 'Agent de sécurité',
              nom: depotage.nomAgentSecurite ?? null,
              url: depotage.signatureAgentSecuritePath ? publicFileUrl(depotage.signatureAgentSecuritePath) : null,
            }]
          : []),
        {
          label: 'Technicien',
          nom: depotage.technicien ? `${depotage.technicien.prenom} ${depotage.technicien.nom}` : null,
          url: depotage.signatureTechnicienPath ? publicFileUrl(depotage.signatureTechnicienPath) : null,
        },
      ],
    };
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function createDepotage(req: Request, res: Response, next: NextFunction) {
  try {
    // Liste blanche des champs acceptés (évite le mass-assignment : technicienId/isSynced/etc.).
    const b = req.body as Record<string, unknown>;
    const siteId = String(b.siteId ?? '');
    if (!siteId) throw new AppError('Site requis', 400);
    // Sans ce contrôle, un technicien pouvait injecter un dépotage sur le site
    // d'un concurrent et corrompre sa réconciliation carburant.
    await assertSiteInPerimetre(req.user!.id, siteId);
    let ligneLivraisonId = b.ligneLivraisonId ? String(b.ligneLivraisonId) : null;

    // Idempotence : le mobile envoie un UUID stable via le header Idempotency-Key,
    // réutilisé comme identifiant du dépotage. Un rejeu de la file (réponse perdue
    // sur réseau lent) retrouve le dépotage déjà créé et le renvoie sans doublon.
    const clientUuid = idempotencyKey(req);
    if (clientUuid) {
      const deja = memeAuteur(await prisma.depotage.findUnique({ where: { id: clientUuid } }), req.user!.id);
      if (deja) return res.status(200).json({ success: true, data: deja, idempotent: true });
    }

    // Une ligne de plan ciblée doit appartenir AU MÊME site (anti-corruption croisée).
    if (ligneLivraisonId) {
      const ligne = await prisma.ligneLivraison.findUnique({
        where: { id: ligneLivraisonId },
        select: { siteId: true, bonLivraison: { select: { statut: true } } },
      });
      if (ligne && ligne.siteId !== siteId) throw new AppError('La ligne de plan ne correspond pas au site du dépotage', 400);
      // Bon annulé ou supprimé pendant que le technicien était hors réseau : le
      // gasoil est bien dans la cuve, le dépotage ne doit pas rester bloqué dans
      // le téléphone. Il suit alors le rattachement automatique ci-dessous.
      if (!ligne || ligne.bonLivraison.statut === 'ANNULE') ligneLivraisonId = null;
    }

    // RATTACHEMENT AUTOMATIQUE : un dépotage saisi hors-ligne arrive sans ligne
    // (la liste des lignes n'est pas disponible sans réseau), et la ligne restait
    // PREVU pour toujours — plan jamais soldé, manquant fantôme. Si UNE seule
    // ligne ouverte existe pour ce site sur un chargement réel non clos, elle est
    // la destination évidente ; plusieurs candidates → on ne devine pas.
    let rattachementAuto = false;
    if (!ligneLivraisonId) {
      const ouvertes = await prisma.ligneLivraison.findMany({
        where: {
          siteId,
          statut: { in: ['PREVU', 'PARTIEL'] },
          bonLivraison: { statut: { not: 'ANNULE' }, isBrouillon: false, dateCloture: null },
        },
        select: { id: true, bonLivraison: { select: { numeroBL: true } } },
        take: 2,
      });
      if (ouvertes.length === 1) {
        ligneLivraisonId = ouvertes[0].id;
        rattachementAuto = true;
      }
    }

    // Preuve de présence : le dépotage engage plus de valeur qu'un incident, et
    // c'était pourtant la seule opération terrain SANS contrôle de position — un
    // dépotage entièrement fabriqué à distance était indiscernable. Même règle
    // que les incidents et les maintenances (sites non géolocalisés : ignoré).
    const siteDepotage = await prisma.site.findUnique({
      where: { id: siteId },
      select: { latitude: true, longitude: true, code: true, nom: true },
    });
    if (!siteDepotage) throw new AppError('Site introuvable', 404);
    assertOnSite(siteDepotage, b.latitude, b.longitude, 'le dépotage');

    // Hauteurs mesurées (cm) avant/après : quand la cuve du site est
    // calculable, le serveur convertit et FAIT FOI pour les stocks en litres —
    // les mesures brutes sont conservées (recalcul possible si le barème est
    // corrigé). Sans config cuve, les litres saisis restent la référence.
    const hauteurAvantCm = b.hauteurAvantCm != null && Number.isFinite(Number(b.hauteurAvantCm)) && Number(b.hauteurAvantCm) >= 0
      ? Number(b.hauteurAvantCm) : null;
    const hauteurApresCm = b.hauteurApresCm != null && Number.isFinite(Number(b.hauteurApresCm)) && Number(b.hauteurApresCm) >= 0
      ? Number(b.hauteurApresCm) : null;
    if (hauteurAvantCm != null || hauteurApresCm != null) {
      const cfgCuve = await configCuveDuSite(siteId);
      if (hauteurAvantCm != null) {
        const l = litresPourHauteur(cfgCuve, hauteurAvantCm);
        if (l != null) b.stockAvantLitres = l;
      }
      if (hauteurApresCm != null) {
        const l = litresPourHauteur(cfgCuve, hauteurApresCm);
        if (l != null) b.stockApresLitres = l;
      }
    }

    const { volume, stockAvant, stockApres } = deriveVolume(b);

    // GE actifs du site → validation des heures saisies + réconciliation conso.
    const groupes = await prisma.groupeElectrogene.findMany({
      where: { siteId, isActive: true },
      select: { id: true, puissanceKva: true, statut: true },
    });
    const heuresGE = parseHeuresGE(b.heuresGE, new Set(groupes.map((g) => g.id)));
    const volumeAnnonce = b.volumeAnnonceLitres != null ? Number(b.volumeAnnonceLitres) : null;

    // Prix du litre : celui saisi sur le terrain, sinon le paramètre global.
    const prixSaisi = b.prixLitre != null ? Number(b.prixLitre) : null;
    const prixLitreEffectif = prixSaisi != null && Number.isFinite(prixSaisi) && prixSaisi > 0
      ? prixSaisi
      : (getNum('ge.prixLitreFCFA', 0) || null);

    const photosIn = (b.photos as { url?: string; key?: string }[] | undefined) ?? [];

    // Preuve terrain : minimum de photos prises sur place (comme les incidents).
    const MIN_PHOTOS_DEPOTAGE = 6;
    if (photosIn.length < MIN_PHOTOS_DEPOTAGE) {
      throw new AppError(`Au moins ${MIN_PHOTOS_DEPOTAGE} photos sont requises pour valider un dépotage (${photosIn.length} fournie(s)).`, 422);
    }
    // Déclaration gardiennage : si l'agent est déclaré présent, sa signature
    // fait partie de la validation tripartite. (Champ absent = ancien client.)
    const agentPresent = typeof b.agentPresent === 'boolean' ? b.agentPresent : null;
    if (agentPresent === true && !b.signatureAgentSecuritePath) {
      throw new AppError("L'agent est déclaré présent : sa signature est requise.", 422);
    }
    // Technicien : sa signature valide le dépotage (comme la clôture de maintenance).
    if (!b.signatureTechnicienPath) {
      throw new AppError('La signature du technicien est requise pour valider le dépotage.', 422);
    }
    // Chauffeur : signature ET nom obligatoires — une signature sans savoir QUI
    // signe ne vaut rien en litige, on exige donc les deux.
    if (!b.signatureChauffeurPath || !b.nomChauffeur || !String(b.nomChauffeur).trim()) {
      throw new AppError('La signature et le nom du chauffeur sont requis pour valider le dépotage.', 422);
    }

    // Preuve obligatoire : un écart de livraison anormal (jauge vs annoncé)
    // exige au moins une photo. Vérifié AVANT toute écriture → rien n'est créé
    // si la preuve manque (le formulaire mobile bloque déjà en amont).
    if (volumeAnnonce != null && volumeAnnonce > 0) {
      const ecartPct = (Math.abs(volume - volumeAnnonce) / volumeAnnonce) * 100;
      const seuilLiv = getNum('carburant.seuilEcartLivraisonPct', 5);
      if (ecartPct > seuilLiv && photosIn.length === 0) {
        throw new AppError(`Écart de livraison de ${Math.round(ecartPct)}% (seuil ${seuilLiv}%) : au moins une photo de preuve est requise.`, 422);
      }
    }

    // Vraisemblance des niveaux (stocks vs capacité cuve, dernier niveau connu) :
    // valeurs inhabituelles → 422 avec la liste, jusqu'à confirmation explicite
    // (confirmerVraisemblance: true). La confirmation est tracée (observations + audit).
    const confirmeVraisemblance = b.confirmerVraisemblance === true;
    const avertissements = await verifierDepotage(siteId, { stockAvant, stockApres, volume });
    // ANTI-DOUBLON (incident du 05/09 : 2 × 1000 L enregistrés pour UNE seule
    // livraison prévue) : l'idempotence ne couvre que le REJEU de la même
    // saisie — deux saisies distinctes de la même livraison physique (resaisie
    // après une erreur perçue, deux personnes sur le même dépotage) passaient
    // sans un mot. Un dépotage récent sur le même site déclenche désormais la
    // confirmation explicite, comme les valeurs inhabituelles. Le rejeu de la
    // file n'est pas concerné : il court-circuite plus haut (Idempotency-Key).
    const fenetreDoublonMin = getNum('depotage.antiDoublonMinutes', 120);
    if (fenetreDoublonMin > 0) {
      const recent = await prisma.depotage.findFirst({
        where: { siteId, createdAt: { gte: new Date(Date.now() - fenetreDoublonMin * 60_000) } },
        orderBy: { createdAt: 'desc' },
        select: { reference: true, volumeLitres: true, createdAt: true, technicien: { select: { nom: true, prenom: true } } },
      });
      if (recent) {
        avertissements.push({
          code: 'DEPOTAGE_DOUBLON',
          champ: 'volumeLitres',
          message: `Un dépotage de ${Math.round(Number(recent.volumeLitres))} L (${recent.reference ?? 'sans référence'}) a déjà été enregistré sur ce site à ${recent.createdAt.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lome' })}${recent.technicien ? ` par ${[recent.technicien.prenom, recent.technicien.nom].filter(Boolean).join(' ')}` : ''}. Vérifiez qu'il ne s'agit pas d'un double enregistrement de la même livraison.`,
        });
      }
    }
    if (avertissements.length && !confirmeVraisemblance) {
      return res.status(422).json({
        success: false,
        error: 'Certaines valeurs saisies semblent inhabituelles - vérifiez puis confirmez.',
        confirmationRequise: true,
        avertissements,
      });
    }
    // CHAUFFEUR SIGNATAIRE vs CHAUFFEUR DÉCLARÉ au départ du dépôt. C'est le
    // levier anti-fraude le plus fort pour l'effort le plus faible : un camion
    // confié à quelqu'un d'autre en route ne se voyait nulle part. Le nom saisi
    // sur site n'est jamais pré-rempli avec le déclaré — sinon le contrôle
    // validerait sa propre hypothèse.
    let chauffeurId: string | null = null;
    let anomalieChauffeur: string | null = null;
    if (ligneLivraisonId) {
      const contexte = await prisma.ligneLivraison.findUnique({
        where: { id: ligneLivraisonId },
        select: { bonLivraison: { select: { transporteurId: true, chauffeur: { select: { id: true, nom: true } } } } },
      });
      const declare = contexte?.bonLivraison.chauffeur ?? null;
      const c = await resoudreChauffeur(b.nomChauffeur, contexte?.bonLivraison.transporteurId ?? null);
      chauffeurId = c?.id ?? null;
      if (declare && b.nomChauffeur && !memeChauffeur(b.nomChauffeur, declare.nom)) {
        anomalieChauffeur = `⚠ Chauffeur différent de celui déclaré au départ (déclaré : ${declare.nom}, signataire : ${String(b.nomChauffeur).trim()}).`;
      }
    } else {
      const c = await resoudreChauffeur(b.nomChauffeur, null);
      chauffeurId = c?.id ?? null;
    }

    const obsDepotage = [
      b.observations ? String(b.observations) : '',
      avertissements.length && confirmeVraisemblance ? traceConfirmation(avertissements) : '',
    ].filter(Boolean).join('\n') || null;

    // Dépotage + photos écrits de façon ATOMIQUE : si l'insertion des photos
    // échoue, le dépotage est annulé (plus de « sauvé mais erreur 400 » →
    // plus de doublons au réessai de la sync).
    const depotage = await prisma.$transaction(async (tx) => {
      // Sérialise les opérations carburant du site (verrou auto-libéré au commit),
      // PUIS réconcilie : deux dépotages/clôtures simultanés ne lisent plus le même
      // « dépotage précédent » → plus de double comptage de la consommation.
      await verrouSiteCarburant(tx, siteId);
      const recon = await reconcileDepotage({
        siteId,
        stockAvant,
        volumeReel: volume,
        volumeAnnonce: Number.isFinite(volumeAnnonce as number) ? volumeAnnonce : null,
        heuresGE,
        groupes,
      }, tx);

      const dep = await tx.depotage.create({
        data: {
          ...(clientUuid ? { id: clientUuid } : {}),
          reference: await genererReference(tx, 'DEP', b.dateDepotage ? new Date(String(b.dateDepotage)) : new Date()),
          siteId,
          ligneLivraisonId,
          dateDepotage: dateBornee(b.dateDepotage),
          technicienId: req.user!.id, // toujours l'utilisateur courant, jamais le client
          volumeLitres: volume,
          stockAvantLitres: stockAvant,
          fournisseur: b.fournisseur ? String(b.fournisseur) : null,
          numeroBonLivraison: b.numeroBonLivraison ? String(b.numeroBonLivraison) : null,
          prixLitre: prixLitreEffectif,
          // coutTotal n'était JAMAIS écrit, alors qu'il est sommé dans le rapport
          // mensuel et imprimé dans le PDF envoyé à la direction : celui-ci
          // affichait « Coût total : 0 FCFA » sur du carburant.
          coutTotal: prixLitreEffectif != null ? Math.round(volume * prixLitreEffectif) : null,
          observations: obsDepotage,
          latitude: b.latitude != null ? Number(b.latitude) : null,
          longitude: b.longitude != null ? Number(b.longitude) : null,
          nomChauffeur: b.nomChauffeur ? String(b.nomChauffeur) : null,
          chauffeurId,
          signatureChauffeurPath: b.signatureChauffeurPath ? String(b.signatureChauffeurPath) : null,
          nomAgentSecurite: b.nomAgentSecurite ? String(b.nomAgentSecurite) : null,
          agentPresent,
          signatureAgentSecuritePath: b.signatureAgentSecuritePath ? String(b.signatureAgentSecuritePath) : null,
          signatureTechnicienPath: b.signatureTechnicienPath ? String(b.signatureTechnicienPath) : null,
          bonLivraisonPath: b.bonLivraisonPath ? String(b.bonLivraisonPath) : null,
          stockApresLitres: stockApres,
          hauteurAvantCm,
          hauteurApresCm,
          volumeAnnonceLitres: recon.volumeAnnonceLitres,
          gasoilAttenduLitres: recon.gasoilAttenduLitres,
          ecartConsoLitres: recon.ecartConsoLitres,
          ecartLivraisonLitres: recon.ecartLivraisonLitres,
          analyseDepotage: [
            rattachementAuto ? 'Rattaché automatiquement à la seule ligne de plan ouverte du site (dépotage saisi sans ligne - probablement hors-ligne).' : null,
            anomalieChauffeur,
            recon.analyseDepotage,
          ].filter(Boolean).join('\n') || null,
          heuresGE: { create: heuresGE.map((h) => ({ groupeId: h.groupeId, indexHeuresGE: h.indexHeuresGE })) },
        },
        include: { site: { select: { code: true, nom: true } } },
      });

      // Photos des travaux de dépotage (uploadées par la sync → clés MinIO).
      const photosData = photosIn
        .filter((p) => p && p.key)
        .map((p) => ({ entityType: 'depotage', entityId: dep.id, url: p.url ?? '', minioKey: p.key! }));
      if (photosData.length) await tx.photo.createMany({ data: photosData });

      // Statut de la ligne de plan recalculé DANS la transaction : en post-commit
      // « best effort », un échec laissait la ligne PREVU pour toujours (dépotage
      // enregistré, plan jamais soldé). Atomique désormais — et un rollback est
      // rejoué proprement par la sync mobile (idempotence par UUID, pas de doublon).
      await syncLigneLivraison(dep.ligneLivraisonId, tx);

      return dep;
    });

    // Post-commit (best-effort) : le dépotage EST déjà créé → un échec ici ne doit pas
    // renvoyer 500 (sinon la sync mobile rejouerait et créerait un doublon).
    clearMemo(); // toujours : nouvelles données → invalide manquants/forecast (avant la sync, pour ne pas le sauter en cas d'échec)
    try {
      // Anomalies confirmées : enregistrées APRÈS le commit, comme l'audit - un
      // échec ici ne doit pas renvoyer 500 sur un dépotage déjà créé.
      if (avertissements.length && confirmeVraisemblance) {
        await enregistrerAnomalies(avertissements, {
          source: 'DEPOTAGE', siteId: depotage.siteId, depotageId: depotage.id,
          technicienId: depotage.technicienId ?? req.user!.id, confirmee: true,
        });
      }
      await auditLog(req.user!.id, 'CREATE', 'depotages', depotage.id, req.body, req);
      const firstPhotoKey = photosIn.find((p) => p && p.key)?.key;
      io.of('/supervision').emit('stock:updated', {
        depotageId: depotage.id,
        siteId: depotage.siteId,
        siteCode: depotage.site?.code,
        siteNom: depotage.site?.nom,
        stockApresLitres: stockApres,
        volumeLitres: Number(depotage.volumeLitres),
        ecartLivraisonLitres: depotage.ecartLivraisonLitres != null ? Number(depotage.ecartLivraisonLitres) : null,
        photoUrl: firstPhotoKey ? publicFileUrl(firstPhotoKey) : null,
      });
    } catch (e) {
      // Pas de 500 (le dépotage est créé) ; on trace pour exploitation.
      logger.error(`Post-commit dépotage ${depotage.id} : audit/emit échoué`, e);
    }

    // SMS aux contacts du PÉRIMÈTRE du site (prestataires du lot + internes
    // « toutes sociétés ») ayant coché « livraisons » — opt-in : la passerelle
    // est réelle, un SMS par dépotage sur tout le parc coûterait cher.
    // Best-effort et hors réponse : un échec SMS ne doit jamais rejouer la sync.
    void (async () => {
      try {
        const tech = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { nom: true, prenom: true } });
        await notifierIncidentCoupure(
          siteId,
          rendreTemplate('sms.tpl.depotage', {
            site: depotage.site?.nom ?? '',
            litres: String(Math.round(volume)),
            technicien: [tech?.prenom, tech?.nom].filter(Boolean).join(' ') || 'technicien',
            chauffeur: b.nomChauffeur ? String(b.nomChauffeur) : '-',
            stock: stockApres != null ? `Stock : ${Math.round(stockApres)} L.` : '',
          }),
          'DEPOTAGE_LIVRAISON',
          'PASSIVE',
          'livraisons'
        );
      } catch (e) {
        logger.warn(`[sms] notification dépotage ${depotage.id} échouée:`, e);
      }
    })();

    res.status(201).json({ success: true, data: depotage });
  } catch (err) {
    // Rejeu concurrent : deux soumissions du même clientUuid arrivées avant que
    // la 1re ne soit visible → collision de PK. On renvoie le dépotage existant.
    const key = idempotencyKey(req);
    if ((err as { code?: string }).code === 'P2002' && key) {
      const deja = memeAuteur(await prisma.depotage.findUnique({ where: { id: key } }), req.user!.id);
      if (deja) return res.status(200).json({ success: true, data: deja, idempotent: true });
    }
    next(err);
  }
}

export async function updateDepotage(req: Request, res: Response, next: NextFunction) {
  try {
    const existing = await prisma.depotage.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError('Dépotage introuvable', 404);

    // Liste blanche : jamais de technicienId/isSynced/ligneLivraisonId arbitraires.
    await assertSiteInPerimetre(req.user!.id, existing.siteId);
    // `siteId` RETIRÉ de la liste blanche : déplacer un dépotage d'un site à un
    // autre faussait la réconciliation carburant des deux sites (aucun recalcul
    // n'était refait). Une erreur de site se corrige par suppression + resaisie.
    const data = pick<Record<string, unknown>>(req.body, [
      'dateDepotage', 'stockAvantLitres', 'stockApresLitres', 'volumeLitres',
      'fournisseur', 'numeroBonLivraison', 'observations', 'latitude', 'longitude',
      // RATTACHEMENT a posteriori : le mobile propose « Hors plan » (réseau
      // coupé, plan pas encore posé). Sans ces deux champs, un tel dépotage
      // était IRRATTRAPABLE — la ligne du plan restait « prévu », le site
      // sortait en manquant critique chaque nuit, et le seul remède était la
      // suppression (ADMIN), qui détruit photos et signatures.
      'ligneLivraisonId', 'volumeAnnonceLitres',
      'hauteurAvantCm', 'hauteurApresCm',
    ]);

    // Hauteurs mesurées éditées : mêmes règles qu'à la création — cuve
    // calculable → le serveur convertit et fait foi pour les stocks.
    if (data.hauteurAvantCm != null || data.hauteurApresCm != null) {
      const cfgCuve = await configCuveDuSite(existing.siteId);
      if (data.hauteurAvantCm != null) {
        const l = litresPourHauteur(cfgCuve, Number(data.hauteurAvantCm));
        if (l != null) data.stockAvantLitres = l;
      }
      if (data.hauteurApresCm != null) {
        const l = litresPourHauteur(cfgCuve, Number(data.hauteurApresCm));
        if (l != null) data.stockApresLitres = l;
      }
    }

    // La ligne visée doit exister et porter sur LE MÊME site : sinon on
    // déplacerait la livraison d'un site à l'autre par la bande.
    if (data.ligneLivraisonId != null && data.ligneLivraisonId !== '') {
      const ligne = await prisma.ligneLivraison.findUnique({
        where: { id: String(data.ligneLivraisonId) },
        select: { siteId: true },
      });
      if (!ligne) throw new AppError('Ligne de plan introuvable', 404);
      if (ligne.siteId !== existing.siteId) {
        throw new AppError("Cette ligne de plan concerne un autre site que ce dépotage.", 400);
      }
    } else if (data.ligneLivraisonId === '') {
      data.ligneLivraisonId = null; // détachement explicite
    }

    const { volume, stockApres } = deriveVolume({ ...existing, ...data });
    const stockAvant = data.stockAvantLitres != null ? Number(data.stockAvantLitres)
      : existing.stockAvantLitres != null ? Number(existing.stockAvantLitres) : null;
    if (data.dateDepotage) data.dateDepotage = new Date(data.dateDepotage as string);

    // Édition SOUS VERROU + RÉCONCILIATION recalculée : sans cela, modifier le
    // volume ou le stock laissait figés gasoilAttendu/ecartConso/ecartLivraison
    // et l'analyse — l'affichage et le bordereau PDF devenaient incohérents avec
    // le volume réel, et l'édition pouvait lire un stock transitoire d'un autre
    // dépotage en cours sur le même site.
    const heuresGE = (await prisma.depotageHeureGE.findMany({
      where: { depotageId: existing.id },
      select: { groupeId: true, indexHeuresGE: true },
    })).filter((h): h is { groupeId: string; indexHeuresGE: Prisma.Decimal } => h.groupeId != null)
      .map((h) => ({ groupeId: h.groupeId, indexHeuresGE: Number(h.indexHeuresGE) }));
    const groupes = await prisma.groupeElectrogene.findMany({
      where: { siteId: existing.siteId }, select: { id: true, puissanceKva: true, statut: true },
    });

    const prixEdition = existing.prixLitre != null && Number(existing.prixLitre) > 0
      ? Number(existing.prixLitre)
      : (getNum('ge.prixLitreFCFA', 0) || null);

    const updated = await prisma.$transaction(async (tx) => {
      await verrouSiteCarburant(tx, existing.siteId);
      const recon = await reconcileDepotage({
        siteId: existing.siteId, stockAvant, volumeReel: volume,
        volumeAnnonce: data.volumeAnnonceLitres != null ? Number(data.volumeAnnonceLitres)
          : existing.volumeAnnonceLitres != null ? Number(existing.volumeAnnonceLitres) : null,
        heuresGE, groupes, excludeId: existing.id,
      }, tx);
      return tx.depotage.update({
        where: { id: req.params.id },
        data: {
          ...data, volumeLitres: volume, stockApresLitres: stockApres,
          // Le volume a pu changer : le coût suit, sinon le rapport mensuel
          // reste sur l'ancien montant.
          ...(prixEdition != null ? { coutTotal: Math.round(volume * prixEdition) } : {}),
          gasoilAttenduLitres: recon.gasoilAttenduLitres,
          ecartConsoLitres: recon.ecartConsoLitres,
          ecartLivraisonLitres: recon.ecartLivraisonLitres,
          analyseDepotage: recon.analyseDepotage,
        },
      });
    });
    // Re-synchronise la (ou les) ligne(s) de plan impactée(s).
    await syncLigneLivraison(existing.ligneLivraisonId);
    if (updated.ligneLivraisonId !== existing.ligneLivraisonId) await syncLigneLivraison(updated.ligneLivraisonId);
    clearMemo();
    await auditLog(req.user!.id, 'UPDATE', 'depotages', existing.id, data, req);
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

export async function deleteDepotage(req: Request, res: Response, next: NextFunction) {
  try {
    const existing = await prisma.depotage.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError('Dépotage introuvable', 404);
    await prisma.depotage.delete({ where: { id: req.params.id } });
    await syncLigneLivraison(existing.ligneLivraisonId);
    clearMemo();
    await auditLog(req.user!.id, 'DELETE', 'depotages', existing.id, {}, req);
    res.json({ success: true, message: 'Dépotage supprimé' });
  } catch (err) { next(err); }
}

/** Bordereau PDF d'un dépotage : infos, écarts, heures GE, signatures et photos. */
export async function exportDepotagePdf(req: Request, res: Response, next: NextFunction) {
  try {
    const d = await prisma.depotage.findUnique({
      where: { id: req.params.id },
      include: {
        site: { select: { code: true, nom: true, region: true } },
        technicien: { select: { nom: true, prenom: true } },
        heuresGE: { include: { groupe: { select: { numero: true, puissanceKva: true, statut: true } } } },
      },
    });
    if (!d) throw new AppError('Dépotage introuvable', 404);
    // Cloisonnement : ce bordereau embarque 3 signatures manuscrites + les
    // photos — jamais lisible hors périmètre (getDepotageById l'imposait déjà).
    await assertSiteInPerimetre(req.user!.id, d.siteId);

    const photoRows = await prisma.photo.findMany({ where: { entityType: 'depotage', entityId: d.id }, orderBy: { createdAt: 'asc' } });

    // Images depuis MinIO, tolérant aux échecs (clé manquante → on saute).
    const fetchBuf = async (key?: string | null) => {
      if (!key) return null;
      try { return await getObjectBuffer(key); } catch { return null; }
    };
    const photos = (await Promise.all(photoRows.map((p) => fetchBuf(p.minioKey)))).filter((b): b is Buffer => b != null);
    const signatures = [
      { label: 'Chauffeur', nom: d.nomChauffeur, image: await fetchBuf(d.signatureChauffeurPath) },
      { label: 'Agent sécurité', nom: d.nomAgentSecurite, image: await fetchBuf(d.signatureAgentSecuritePath) },
      { label: 'Technicien', nom: d.technicien ? `${d.technicien.prenom} ${d.technicien.nom}` : null, image: await fetchBuf(d.signatureTechnicienPath) },
    ];

    const buffer = await generateDepotagePdf({
      id: d.id,
      dateDepotage: d.dateDepotage,
      site: d.site,
      technicien: d.technicien,
      volumeLitres: Number(d.volumeLitres),
      stockAvantLitres: d.stockAvantLitres != null ? Number(d.stockAvantLitres) : null,
      stockApresLitres: d.stockApresLitres != null ? Number(d.stockApresLitres) : null,
      volumeAnnonceLitres: d.volumeAnnonceLitres != null ? Number(d.volumeAnnonceLitres) : null,
      ecartLivraisonLitres: d.ecartLivraisonLitres != null ? Number(d.ecartLivraisonLitres) : null,
      gasoilAttenduLitres: d.gasoilAttenduLitres != null ? Number(d.gasoilAttenduLitres) : null,
      ecartConsoLitres: d.ecartConsoLitres != null ? Number(d.ecartConsoLitres) : null,
      analyseDepotage: d.analyseDepotage,
      fournisseur: d.fournisseur,
      numeroBonLivraison: d.numeroBonLivraison,
      observations: d.observations,
      heuresGE: d.heuresGE.map((h) => ({
        numero: h.groupe?.numero,
        puissanceKva: h.groupe ? Number(h.groupe.puissanceKva) : null,
        statut: h.groupe?.statut,
        indexHeuresGE: Number(h.indexHeuresGE),
      })),
      signatures,
      photos,
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="bordereau-depotage-${d.id.slice(0, 8)}.pdf"`);
    res.send(buffer);
  } catch (err) { next(err); }
}

export async function exportDepotages(req: Request, res: Response, next: NextFunction) {
  try {
    const { site_id, fournisseur, search } = req.query as Record<string, string>;
    const where: Record<string, unknown> = {};
    if (site_id) where.siteId = site_id;
    if (fournisseur) where.fournisseur = { contains: fournisseur, mode: 'insensitive' };
    // MÊME RECHERCHE que la liste : un export qui ignore le filtre affiché rend
    // un fichier que personne ne reconnaît.
    if (search?.trim()) {
      const q = search.trim();
      const contient = { contains: q, mode: 'insensitive' as const };
      where.OR = [
        { reference: contient },
        { fournisseur: contient },
        { numeroBonLivraison: contient },
        { site: { nom: contient } },
        { site: { code: contient } },
      ];
    }
    // Même périmètre que la liste - l'export contournait le filtre prestataire.
    const perimetreExp = await sitePerimetre(req.user!.id);
    if (isRestreint(perimetreExp)) where.site = perimetreExp;

    const rows = await prisma.depotage.findMany({
      where,
      take: EXPORT_MAX,
      orderBy: { dateDepotage: 'desc' },
      include: {
        site: { select: { nom: true, region: true } },
        technicien: { select: { nom: true, prenom: true } },
        // Chauffeur et camion : l'écart de livraison est structurellement
        // imputable au transport, il doit pouvoir se lire par chauffeur.
        chauffeur: { select: { nom: true } },
        ligneLivraison: { select: { bonLivraison: { select: { numeroBL: true, immatriculation: true } } } },
      },
    });

    await auditLog(req.user!.id, 'EXPORT', 'depotages', undefined, { count: rows.length }, req);
    await sendTabular(res, req.params.format, 'depotages', 'Dépotages carburant', [{
      name: 'Depotages',
      columns: [
        { header: 'Site', key: 'site', width: 16 },
        { header: 'Date', key: 'date', width: 18 },
        { header: 'Chauffeur', key: 'chauffeur', width: 22 },
        { header: 'Camion', key: 'camion', width: 14 },
        { header: 'Volume livré (L)', key: 'volume', width: 14 },
        { header: 'Volume annoncé (L)', key: 'annonce', width: 16 },
        { header: 'Écart livraison (L)', key: 'ecartLiv', width: 16 },
        { header: 'Stock après (L)', key: 'stockApres', width: 14 },
        { header: 'Fournisseur', key: 'fournisseur', width: 20 },
        { header: 'Bon livraison', key: 'bl', width: 18 },
        { header: 'Référence', key: 'reference', width: 18 },
        { header: 'Région', key: 'region', width: 14 },
        { header: 'Technicien', key: 'technicien', width: 20 },
        { header: 'Stock avant (L)', key: 'stockAvant', width: 14 },
        { header: 'Coût total (FCFA)', key: 'coutTotal', width: 16 },
      ],
      rows: rows.map((d) => ({
        reference: d.reference ?? '',
        region: d.site?.region ?? '',
        technicien: d.technicien ? `${d.technicien.prenom} ${d.technicien.nom}` : '',
        stockAvant: d.stockAvantLitres != null ? Number(d.stockAvantLitres) : '',
        coutTotal: d.coutTotal != null ? Number(d.coutTotal) : '',
        site: d.site?.nom ?? '',
        date: d.dateDepotage.toLocaleString('fr-FR'),
        chauffeur: d.chauffeur?.nom ?? d.nomChauffeur ?? '',
        camion: d.ligneLivraison?.bonLivraison?.immatriculation ?? '',
        volume: Number(d.volumeLitres),
        annonce: d.volumeAnnonceLitres != null ? Number(d.volumeAnnonceLitres) : '',
        ecartLiv: d.ecartLivraisonLitres != null ? Number(d.ecartLivraisonLitres) : '',
        stockApres: d.stockApresLitres != null ? Number(d.stockApresLitres) : '',
        fournisseur: d.fournisseur ?? '',
        bl: d.numeroBonLivraison ?? d.ligneLivraison?.bonLivraison?.numeroBL ?? '',
      })),
    }]);
  } catch (err) { next(err); }
}
