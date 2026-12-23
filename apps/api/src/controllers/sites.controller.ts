import { Request, Response, NextFunction } from 'express';
import ExcelJS from 'exceljs';
import { PowerConfig, StatutGE, FormeCuve, Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../utils/AppError';
import { pick } from '../utils/pick';
import { dateMiseEnService, texteOuNull } from '../utils/dateSite';
import { paginate } from '../utils/paginator';
import { triListe } from '../utils/triListe';
import { auditLog } from '../services/audit.service';
import { cacheService } from '../services/cache.service';
import { etatsCarburant } from '../services/stockSite.service';
import { calculerStockSite } from '../utils/calculator';
import { geParams, getNum, typesLiaison } from '../services/settings.service';
import { forecastSites } from '../services/replenishment.service';
import { buildXlsx, setXlsxHeaders } from '../utils/excel';
import { sendTabular, EXPORT_MAX } from '../utils/exporter';
import { generateEtiquettesQrPdf } from '../services/pdf.service';
import { sitePerimetre, assertSiteInPerimetre } from '../utils/perimetre';
import { descendantsTransmission, assertSansCycle } from '../utils/transmission';
import { hauteurMaxCm, resoudreConfigCuve, volumeMaxLitres } from '../utils/cuve';
import { validerPointsBareme } from '../utils/baremeSaisi';
import { SELECT_MODELE_CUVE, configPropre, configsModeles, cuveEffective } from '../services/cuve.service';
import { prestataireDe, responsableVisible } from './zonesMaintenance.controller';
import { filtreZone } from '../utils/filtreZone';
import { roleGE, roleGroupeVerifie, roleVerifie } from '../utils/coherenceEnergie';
import { publicFileUrl } from '../services/storage.service';
import { memo } from '../utils/memo';

/**
 * Configurations énergie éligibles au contrat SOLAIRE : celles qui embarquent
 * un champ photovoltaïque (hybrides ou solaire pur). Un site sans panneaux
 * (CEET/GE seuls) ne peut donc pas être rattaché à un lot solaire. Source de
 * vérité de la règle « seuls les sites hybrides ou solaires sont éligibles ».
 */
export const CONFIGS_SOLAIRES: readonly PowerConfig[] = ['HYBRIDE_GE', 'HYBRIDE_CEET_GE', 'SOLAIRE_UNIQUEMENT'];
export const estConfigSolaire = (c: PowerConfig | string | null | undefined): boolean =>
  !!c && (CONFIGS_SOLAIRES as readonly string[]).includes(c);

// Colonnes du modèle d'import / export (en-têtes normalisés → champ).
const IMPORT_COLUMNS = [
  { key: 'code', header: 'code' },
  { key: 'nom', header: 'nom' },
  { key: 'region', header: 'region' },
  { key: 'ville', header: 'ville' },
  { key: 'adresse', header: 'adresse' },
  { key: 'latitude', header: 'latitude' },
  { key: 'longitude', header: 'longitude' },
  { key: 'powerConfig', header: 'powerConfig' },
  { key: 'statutGE', header: 'statutGE' },
  { key: 'puissanceGEkva', header: 'puissanceGEkva' },
  { key: 'lot', header: 'lot' },
  { key: 'typePylone', header: 'typePylone' },
  { key: 'typeSite', header: 'typeSite' },
  { key: 'dateMiseEnService', header: 'dateMiseEnService' },
  { key: 'hasClimatiseur', header: 'climatiseur' },
  { key: 'hasExtincteurs', header: 'extincteurs' },
  { key: 'cuveVolumeLitres', header: 'cuveVolumeLitres' },
  { key: 'formeCuve', header: 'formeCuve' },
  { key: 'cuveDimensions', header: 'cuveDimensions' },
  { key: 'cuveLongueurCm', header: 'cuveLongueurCm' },
  { key: 'cuveLargeurCm', header: 'cuveLargeurCm' },
  { key: 'cuveHauteurCm', header: 'cuveHauteurCm' },
  { key: 'cuveDiametreCm', header: 'cuveDiametreCm' },
  // Par NOM (référentiel Administration → Modèles de cuve) : la capacité suit.
  { key: 'modeleCuve', header: 'modeleCuve' },
  // Zone de maintenance (terrain) par NOM : Administration → Zones de maintenance.
  { key: 'zoneMaintenance', header: 'zoneMaintenance' },
  { key: 'puissanceGE2', header: 'puissanceGE2' },
  { key: 'statutGE2', header: 'statutGE2' },
  { key: 'hasGardien', header: 'gardien' },
  { key: 'gardiennageNuitSeulement', header: 'gardienNuit' },
  { key: 'societeGardiennage', header: 'societeGardiennage' },
  { key: 'telephoneSite', header: 'telephoneSite' },
  { key: 'marqueGE', header: 'marqueGE' },
  { key: 'marqueGE2', header: 'marqueGE2' },
  { key: 'nodeId', header: 'nodeId' },
];

// Normalise un en-tête : minuscules, sans accents ni séparateurs.
const norm = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');

// Synonymes acceptés (normalisés) → champ Site.
const HEADER_ALIASES: Record<string, string> = {
  code: 'code',
  nom: 'nom', name: 'nom',
  region: 'region',
  ville: 'ville', city: 'ville',
  adresse: 'adresse', address: 'adresse',
  latitude: 'latitude', lat: 'latitude',
  longitude: 'longitude', lng: 'longitude', lon: 'longitude',
  powerconfig: 'powerConfig', configenergie: 'powerConfig', configurationenergie: 'powerConfig',
  statutge: 'statutGE',
  puissancegekva: 'puissanceGEkva', puissancekva: 'puissanceGEkva', kva: 'puissanceGEkva',
  lot: 'lot', codelot: 'lot', lotcode: 'lot',
  typepylone: 'typePylone', pylone: 'typePylone', pylon: 'typePylone',
  climatiseur: 'hasClimatiseur', clim: 'hasClimatiseur', hasclimatiseur: 'hasClimatiseur',
  extincteurs: 'hasExtincteurs', extincteur: 'hasExtincteurs', hasextincteurs: 'hasExtincteurs',
  cuvevolumelitres: 'cuveVolumeLitres', volumecuve: 'cuveVolumeLitres', volumegasoil: 'cuveVolumeLitres', capacitecuve: 'cuveVolumeLitres',
  formecuve: 'formeCuve', forme: 'formeCuve',
  cuvedimensions: 'cuveDimensions', dimensionscuve: 'cuveDimensions', dimensions: 'cuveDimensions',
  cuvelongueurcm: 'cuveLongueurCm', longueurcuve: 'cuveLongueurCm', longueurcuvecm: 'cuveLongueurCm',
  cuvelargeurcm: 'cuveLargeurCm', largeurcuve: 'cuveLargeurCm', largeurcuvecm: 'cuveLargeurCm',
  cuvehauteurcm: 'cuveHauteurCm', hauteurcuve: 'cuveHauteurCm', hauteurcuvecm: 'cuveHauteurCm',
  cuvediametrecm: 'cuveDiametreCm', diametrecuve: 'cuveDiametreCm', diametrecuvecm: 'cuveDiametreCm',
  puissancege2: 'puissanceGE2', puissgege2: 'puissanceGE2', kvage2: 'puissanceGE2',
  statutge2: 'statutGE2',
  gardien: 'hasGardien', hasgardien: 'hasGardien', agentsecurite: 'hasGardien', agentdesecurite: 'hasGardien',
  gardiennuit: 'gardiennageNuitSeulement', postedenuit: 'gardiennageNuitSeulement', nuitseulement: 'gardiennageNuitSeulement',
  nodeid: 'nodeId', enodeb: 'nodeId', enodebid: 'nodeId',
  modelecuve: 'modeleCuve', typecuve: 'modeleCuve',
  zonemaintenance: 'zoneMaintenance', zone: 'zoneMaintenance', actifmaintenancearea: 'zoneMaintenance',
  societegardiennage: 'societeGardiennage', gardiennage: 'societeGardiennage', societedegardiennage: 'societeGardiennage',
  telephonesite: 'telephoneSite', telephone: 'telephoneSite', tel: 'telephoneSite', contact: 'telephoneSite',
  datemiseenservice: 'dateMiseEnService', miseenservice: 'dateMiseEnService', datemiseservice: 'dateMiseEnService',
  typesite: 'typeSite', naturesite: 'typeSite', naturedusite: 'typeSite',
  marquege: 'marqueGE', marque: 'marqueGE',
  marquege2: 'marqueGE2',
};

/**
 * @swagger
 * /sites:
 *   get:
 *     tags: [Sites]
 *     summary: Liste des sites avec filtres et pagination
 */
/** Recherche texte de la liste, reprise par l'export. */
const filtreRecherche = (search: string) => [
  { nom: { contains: search, mode: 'insensitive' } },
  { region: { contains: search, mode: 'insensitive' } },
];

export async function getSites(req: Request, res: Response, next: NextFunction) {
  try {
    const { region, statut_ge, power_config, power_configs, prestataire_id, type_site, zone_id, search, page = '1', limit = '20', sort = 'nom' } = req.query as Record<string, string>;

    const where: Record<string, unknown> = { isActive: true };
    if (region) where.region = region;
    Object.assign(where, filtreZone(zone_id));
    // Nature du site : sert à cibler une population (les centres techniques,
    // par exemple) pour y poser des exclusions contractuelles en une fois.
    if (type_site) where.typeSite = type_site;
    if (statut_ge) where.statutGE = statut_ge;
    if (power_config) where.powerConfig = power_config;
    // Multi-sélection (pastilles) : power_configs=A,B — OU entre configs,
    // liste blanche sur l'enum. Prioritaire sur power_config (hérité).
    if (power_configs) {
      const liste = power_configs.split(',').map((v) => v.trim())
        .filter((v) => ['CEET_GE', 'CEET_UNIQUEMENT', 'GE_UNIQUEMENT', 'HYBRIDE_GE', 'SOLAIRE_UNIQUEMENT', 'HYBRIDE_CEET_GE'].includes(v));
      if (liste.length) where.powerConfig = { in: liste };
    }
    // Filtre prestataire TOUS CONTRATS : sites dont il tient le lot passif OU
    // le lot solaire (dans AND — le OR de la recherche vit à côté).
    if (prestataire_id) {
      where.AND = [{
        OR: [
          { lot: { assignments: { some: { prestataireId: prestataire_id } } } },
          { lotSolaire: { assignments: { some: { prestataireId: prestataire_id } } } },
        ],
      }];
    }
    // Le code du site n'est plus exposé dans l'interface : la recherche porte
    // sur le nom et la localisation, jamais sur le code.
    if (search) where.OR = filtreRecherche(search);

    // Périmètre prestataire : tout utilisateur rattaché à un prestataire
    // (technicien COMME superviseur) ne voit que les sites de ses lots.
    Object.assign(where, await sitePerimetre(req.user!.id));

    // Mode « tous » (sélecteurs, liste mobile) : pas de pagination (le paginateur
    // plafonne à 200, ce qui tronquerait les sites au-delà).
    if ((req.query.all as string) === 'true') {
      // Variante LÉGÈRE pour les listes déroulantes du portail : un sélecteur
      // n'a besoin que du nom. Le barémage embarqué ci-dessous peut atteindre
      // 1000 points par cuve - utile au cache hors-ligne du mobile, inutile et
      // coûteux dans une liste de choix.
      if ((req.query.light as string) === 'true') {
        const legers = await prisma.site.findMany({
          where, orderBy: { nom: 'asc' }, take: 2000,
          select: { id: true, code: true, nom: true, region: true, typeSite: true },
        });
        return res.json({ success: true, data: legers });
      }
      // Barème embarqué : la liste « tous » est le cache hors-ligne du mobile,
      // qui doit convertir hauteur → litres sans réseau (dépotages, relevés).
      const sites = await prisma.site.findMany({
        where, orderBy: { nom: 'asc' }, take: 2000,
        include: { baremage: { orderBy: { hauteurCm: 'asc' }, select: { hauteurCm: true, litres: true } } },
      });
      return res.json({ success: true, data: sites });
    }

    // Tri d'en-tête délégué (liste blanche — l'ancien `sort` libre partait tel
    // quel dans Prisma : une clé inconnue faisait un 500) ; défaut : nom.
    const triExplicite = triListe(
      { tri: req.query.tri ?? sort, sens: req.query.sens },
      {
        nom: (s) => ({ nom: s }),
        region: (s) => ({ region: s }),
        ville: (s) => ({ ville: s }),
        powerConfig: (s) => ({ powerConfig: s }),
        statutGE: (s) => ({ statutGE: s }),
        puissanceGEkva: (s) => ({ puissanceGEkva: s }),
        // Colonnes optionnelles (catalogue /config).
        typePylone: (s) => ({ typePylone: s }),
        typeSite: (s) => ({ typeSite: s }),
        // Tri par ancienneté : la question « quels sont mes sites les plus
        // vieux » se pose depuis l'en-tête, pas par un export.
        dateMiseEnService: (s) => ({ dateMiseEnService: s }),
        cuveVolumeLitres: (s) => ({ cuveVolumeLitres: s }),
        telephoneSite: (s) => ({ telephoneSite: s }),
        gardiennage: (s) => ({ societeGardiennage: s }),
      },
      { nom: 'asc' }
    );

    const { data, meta } = await paginate(
      prisma.site,
      {
        where,
        orderBy: triExplicite ?? { nom: 'asc' },
        // La marque GE vit sur les groupes (pas sur le site) : nécessaire à la
        // colonne optionnelle « Marque GE ». Les titulaires des deux contrats
        // alimentent la colonne optionnelle « Prestataires ».
        include: {
          groupes: { where: { isActive: true }, orderBy: { numero: 'asc' }, select: { numero: true, marque: true } },
          lot: { select: { code: true, assignments: { select: { scope: true, prestataire: { select: { nom: true } } }, orderBy: { scope: 'asc' as const } } } },
          lotSolaire: { select: { code: true, assignments: { where: { scope: 'SOLAIRE' as const }, select: { prestataire: { select: { nom: true } } } } } },
          zoneMaintenance: { select: { id: true, nom: true } },
        },
      },
      { page: parseInt(page), limit: parseInt(limit) }
    );

    const rangs = await rangsAnciennete();
    const avecRang = (data as { id: string }[]).map((s) => ({ ...s, rangAnciennete: rangs.get(s.id) ?? null }));
    res.json({ success: true, data: avecRang, meta });
  } catch (err) { next(err); }
}

export async function getSiteById(req: Request, res: Response, next: NextFunction) {
  try {
    await assertSiteInPerimetre(req.user!.id, req.params.id);
    const site = await prisma.site.findUnique({
      where: { id: req.params.id },
      include: {
        lot: {
          include: {
            assignments: {
              include: { prestataire: { select: { id: true, nom: true, contactCommercial: true, contactTechnique: true } } },
              orderBy: { scope: 'asc' },
            },
          },
        },
        // Lot SOLAIRE (découpage distinct du lot passif/actif) + son titulaire.
        lotSolaire: { include: { assignments: { where: { scope: 'SOLAIRE' }, include: { prestataire: { select: { id: true, nom: true } } } } } },
        gardiennagePrestataire: { select: { id: true, nom: true, contactTechnique: true } },
        groupes: { where: { isActive: true }, orderBy: { numero: 'asc' } },
        baremage: { orderBy: { hauteurCm: 'asc' }, select: { hauteurCm: true, litres: true } },
        modeleCuve: { select: SELECT_MODELE_CUVE },
        zoneMaintenance: { select: {
          id: true, nom: true,
          responsable: { select: { id: true, nom: true, prenom: true, telephone: true, email: true, societe: true, prestataireId: true } },
          membres: { orderBy: { createdAt: 'asc' }, select: { contact: { select: { id: true, nom: true, prenom: true, telephone: true, email: true, societe: true, prestataireId: true } } } },
        } },
        parentTransmission: { select: { id: true, nom: true } },
        enfantsTransmission: { where: { isActive: true }, select: { id: true, nom: true }, orderBy: { nom: 'asc' } },
      },
    });
    if (!site) throw new AppError('Site introuvable', 404);

    // État de la conversion hauteur → litres : calculable ?, volume théorique à
    // hauteur max, écart au volume nominal déclaré (contrôle de cohérence).
    // La conversion est celle qui FAIT FOI : barème propre, sinon modèle de
    // cuve, sinon dimensions du site.
    const effective = cuveEffective(site);
    const configCuve = effective.config;
    const volumeTheorique = volumeMaxLitres(configCuve);
    const nominal = site.cuveVolumeLitres != null ? Number(site.cuveVolumeLitres) : null;
    // Photos des mesures terrain (plaque, cuve, barème) — les plus récentes.
    const photosCuve = await prisma.photo.findMany({
      where: { entityType: 'site_cuve', entityId: site.id },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { id: true, url: true, minioKey: true, createdAt: true },
    });
    const cuve = {
      source: effective.source,
      modele: effective.modele,
      photos: photosCuve.map((p) => ({ id: p.id, createdAt: p.createdAt, url: p.minioKey ? publicFileUrl(p.minioKey) : p.url })),
      calculable: volumeTheorique != null,
      hauteurMaxCm: hauteurMaxCm(configCuve),
      volumeTheoriqueLitres: volumeTheorique,
      // > 15 % d'écart entre volume calculé et nominal déclaré : dimensions ou
      // barème probablement faux — signalé dans la fiche, jamais bloquant.
      ecartNominalPct: volumeTheorique != null && nominal
        ? Math.round(Math.abs(volumeTheorique - nominal) / nominal * 1000) / 10
        : null,
    };

    // Compteur vidange par GE : dernier index horaire relevé + heures écoulées
    // depuis la dernière vidange confirmée (null si jamais enregistrée).
    const derniers = await prisma.releveEnergie.findMany({
      where: { source: 'GE', groupeId: { in: site.groupes.map((g) => g.id) }, indexHeuresGE: { not: null } },
      orderBy: { dateReleve: 'desc' },
      select: { groupeId: true, indexHeuresGE: true },
    });
    const idxMap = new Map<string, number>();
    for (const r of derniers) {
      if (r.groupeId && !idxMap.has(r.groupeId)) idxMap.set(r.groupeId, Number(r.indexHeuresGE));
    }
    const groupes = site.groupes.map((g) => ({
      ...g,
      dernierIndexHeures: idxMap.get(g.id) ?? null,
      heuresDepuisVidange:
        g.indexHeuresDerniereVidange != null && idxMap.has(g.id)
          ? Math.max(0, idxMap.get(g.id)! - Number(g.indexHeuresDerniereVidange))
          : null,
    }));
    // Champs cuve de premier niveau = la conversion QUI FAIT FOI : c'est ce que
    // lit le mobile pour convertir les hauteurs d'un dépotage. Rattacher un
    // site à un modèle ne demande donc pas de nouvelle version de l'app. La
    // configuration stockée sur la fiche (à éditer) est dans `cuvePropre`.
    const { modeleCuve, zoneMaintenance, ...reste } = site;
    const prestataireLecteur = await prestataireDe(req.user!.id);
    res.json({
      success: true,
      data: {
        ...reste,
        formeCuve: configCuve.formeCuve ?? null,
        cuveLongueurCm: configCuve.cuveLongueurCm ?? null,
        cuveLargeurCm: configCuve.cuveLargeurCm ?? null,
        cuveHauteurCm: configCuve.cuveHauteurCm ?? null,
        cuveDiametreCm: configCuve.cuveDiametreCm ?? null,
        baremage: configCuve.baremage ?? [],
        cuvePropre: configPropre(site),
        modeleCuve: modeleCuve ? { id: modeleCuve.id, nom: modeleCuve.nom, capaciteLitres: Number(modeleCuve.capaciteLitres) } : null,
        zoneMaintenance: zoneMaintenance
          ? {
            id: zoneMaintenance.id, nom: zoneMaintenance.nom,
            responsable: responsableVisible(zoneMaintenance.responsable, prestataireLecteur),
            equipiers: zoneMaintenance.membres.map((m) => responsableVisible(m.contact, prestataireLecteur)),
          }
          : null,
        groupes, cuve, intervalleVidangeHeures: getNum('ge.intervalleVidangeHeures', 250),
      },
    });
  } catch (err) { next(err); }
}

/**
 * Campagne terrain : un TECHNICIEN (ou superviseur) renseigne la config de la
 * cuve du site où il se trouve — forme, dimensions internes mesurées au mètre
 * ruban, volume nominal lu sur la plaque. Liste blanche restreinte à la cuve
 * (rien d'autre du site n'est modifiable par ce canal), périmètre vérifié,
 * audit systématique. Le contrôle de cohérence (écart volume calculé/nominal)
 * signale les mesures farfelues dans la fiche web.
 */
export async function updateCuveSite(req: Request, res: Response, next: NextFunction) {
  try {
    await assertSiteInPerimetre(req.user!.id, req.params.id);
    const site = await prisma.site.findUnique({
      where: { id: req.params.id },
      select: { id: true, modeleCuve: { select: { nom: true } } },
    });
    if (!site) throw new AppError('Site introuvable', 404);
    // Cuve rattachée à un modèle : sa conversion et sa capacité viennent du
    // modèle. Une mesure au mètre ruban n'y changerait rien - et la capacité
    // saisie écraserait celle du modèle.
    if (site.modeleCuve) {
      throw new AppError(`La cuve de ce site est une « ${site.modeleCuve.nom} » : elle est déjà calculable, aucune mesure n'est nécessaire.`, 409);
    }

    const b = req.body as Record<string, unknown>;
    const numOuNull = (v: unknown) => {
      if (v == null || v === '') return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 1e5) throw new AppError('Dimension invalide', 400);
      return n;
    };
    const data: Prisma.SiteUncheckedUpdateInput = {};
    if ('formeCuve' in b) {
      const f = b.formeCuve ? String(b.formeCuve).toUpperCase() : null;
      if (f && !['RECTANGULAIRE', 'CYLINDRE_COUCHE'].includes(f)) throw new AppError('Forme de cuve invalide (rectangulaire ou cylindre couché).', 400);
      data.formeCuve = f as FormeCuve | null;
    }
    for (const k of ['cuveLongueurCm', 'cuveLargeurCm', 'cuveHauteurCm', 'cuveDiametreCm', 'cuveVolumeLitres'] as const) {
      if (k in b) data[k] = numOuNull(b[k]);
    }
    if (Object.keys(data).length === 0) throw new AppError('Aucun champ cuve fourni.', 400);

    // Photos d'accompagnement (plaque, cuve, table de barémage) : la preuve qui
    // permet de vérifier une mesure douteuse SANS repasser sur site. Fichiers
    // déjà déposés via /upload/image ({url, key}) — on garde l'historique
    // (chaque campagne de mesure ajoute les siennes, la fiche montre les
    // plus récentes). Le mobile EXIGE 3 photos à la saisie ; le serveur ne
    // borne que le plafond — un upload perdu ne doit jamais bloquer la mesure.
    const brutPhotos = (b.photos as Array<{ url?: string; key?: string }> | undefined) ?? [];
    if (!Array.isArray(brutPhotos) || brutPhotos.length > 5) throw new AppError('5 photos max par mesure', 400);
    const photos = brutPhotos.filter((p) => p && p.url && p.key);

    const updated = await prisma.site.update({ where: { id: site.id }, data });
    if (photos.length) {
      await prisma.photo.createMany({
        data: photos.map((p) => ({ entityType: 'site_cuve', entityId: site.id, url: p.url!, minioKey: p.key! })),
      });
    }
    await auditLog(req.user!.id, 'UPDATE', 'sites', site.id, { cuve: data, photosCuve: photos.length }, req);
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

/**
 * Remplace la table de barémage de la cuve d'un site (couples hauteur cm →
 * litres du certificat de jaugeage). Remplacement complet : l'édition
 * partielle multiplierait les incohérences (points orphelins d'un ancien
 * barème). Certains certificats sont au centimètre voire au demi-centimètre
 * sur de grandes cuves → jusqu'à 1000 points.
 */
export async function replaceBaremage(req: Request, res: Response, next: NextFunction) {
  try {
    const site = await prisma.site.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!site) throw new AppError('Site introuvable', 404);

    const points = validerPointsBareme((req.body as { points?: unknown }).points);

    await prisma.$transaction([
      prisma.baremageCuve.deleteMany({ where: { siteId: site.id } }),
      ...(points.length
        ? [prisma.baremageCuve.createMany({ data: points.map((p) => ({ ...p, siteId: site.id })) })]
        : []),
    ]);
    await auditLog(req.user!.id, 'UPDATE', 'sites', site.id, { baremage: `${points.length} point(s)` }, req);
    res.json({ success: true, data: { points: points.length } });
  } catch (err) { next(err); }
}

/**
 * Couverture de la campagne « cuves calculables » : combien de sites actifs
 * (hors sites sans GE, donc sans cuve) ont une conversion hauteur → litres
 * opérationnelle — et la liste de ceux qui restent à configurer.
 */
export async function getCouvertureCuves(req: Request, res: Response, next: NextFunction) {
  try {
    const perimetre = await sitePerimetre(req.user!.id);
    const sites = await prisma.site.findMany({
      where: { isActive: true, statutGE: { not: 'PAS_DE_GE' }, ...perimetre },
      select: {
        id: true, nom: true, region: true, formeCuve: true, cuveVolumeLitres: true,
        cuveLongueurCm: true, cuveLargeurCm: true, cuveHauteurCm: true, cuveDiametreCm: true,
        modeleCuveId: true,
        baremage: { orderBy: { hauteurCm: 'asc' }, select: { hauteurCm: true, litres: true } },
      },
    });
    // Barèmes des modèles lus une fois, pas une fois par site.
    const modeles = await configsModeles();
    const restants: { id: string; nom: string; region: string }[] = [];
    let configures = 0;
    for (const s of sites) {
      const modele = s.modeleCuveId ? modeles.get(s.modeleCuveId) : null;
      const ok = resoudreConfigCuve(configPropre(s), modele).source != null;
      if (ok) configures++;
      else restants.push({ id: s.id, nom: s.nom, region: s.region });
    }
    restants.sort((a, b) => a.region.localeCompare(b.region) || a.nom.localeCompare(b.nom));
    res.json({ success: true, data: { total: sites.length, configures, restants } });
  } catch (err) { next(err); }
}

/** Topologie de transmission d'un site : parent et AVAL complet (récursif). */
/**
 * Rattachement de transmission d'UN site (parent + type de liaison) — le geste
 * du NOC quand il découvre une liaison, sans lui ouvrir toute la fiche site.
 */
export async function updateSiteTransmission(req: Request, res: Response, next: NextFunction) {
  try {
    const site = await prisma.site.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!site) throw new AppError('Site introuvable', 404);

    const b = req.body as { parentTransmissionId?: string | null; typeLiaison?: string | null };
    const parentId = b.parentTransmissionId || null;
    const liaison = b.typeLiaison || null;
    if (parentId) {
      if (parentId === site.id) throw new AppError('Un site ne peut pas être son propre amont', 400);
      const parent = await prisma.site.findUnique({ where: { id: parentId }, select: { id: true } });
      if (!parent) throw new AppError('Site amont introuvable', 404);
      await assertSansCycle(site.id, parentId);
    }
    if (liaison && !typesLiaison().some((t) => t.code === liaison)) {
      throw new AppError(`Type de liaison inconnu « ${liaison} »`, 400);
    }

    const updated = await prisma.site.update({
      where: { id: site.id },
      data: { parentTransmissionId: parentId, typeLiaison: parentId ? liaison : null },
      select: { id: true, parentTransmissionId: true, typeLiaison: true },
    });
    await auditLog(req.user!.id, 'UPDATE', 'sites', site.id, { transmission: { parentId, liaison } }, req);
    await cacheService.invalidate('sites:geojson*');
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

export async function getSiteTransmission(req: Request, res: Response, next: NextFunction) {
  try {
    await assertSiteInPerimetre(req.user!.id, req.params.id);
    const site = await prisma.site.findUnique({
      where: { id: req.params.id },
      select: { id: true, nom: true, typeLiaison: true, parentTransmissionId: true, parentTransmission: { select: { id: true, nom: true } } },
    });
    if (!site) throw new AppError('Site introuvable', 404);
    const aval = await descendantsTransmission(site.id);

    // CHAÎNE AMONT complète (site → … → racine) : chaque maillon porte le type
    // de la liaison qui le relie à SON propre amont. Avec l'état de coupure de
    // chaque maillon, la fiche montre PAR OÙ passe le site — et où ça casse.
    type Maillon = { id: string; code: string; nom: string; typeLiaison: string | null };
    const amont: Maillon[] = [];
    const vus = new Set<string>([site.id]);
    let parentId = site.parentTransmissionId;
    while (parentId && !vus.has(parentId) && amont.length < 30) {
      const p = await prisma.site.findUnique({
        where: { id: parentId },
        select: { id: true, code: true, nom: true, typeLiaison: true, parentTransmissionId: true },
      });
      if (!p) break;
      vus.add(p.id);
      amont.push({ id: p.id, code: p.code, nom: p.nom, typeLiaison: p.typeLiaison ?? null });
      parentId = p.parentTransmissionId;
    }

    // Coupures EN COURS sur la chaîne (site compris) : technos coupées par maillon.
    const idsChaine = [site.id, ...amont.map((m) => m.id)];
    const coupures = await prisma.coupureReseau.findMany({
      where: { siteId: { in: idsChaine }, dateFin: null },
      select: { siteId: true, technologie: true },
    });
    const technosCoupees: Record<string, string[]> = {};
    for (const c of coupures) {
      (technosCoupees[c.siteId] ??= []).push(c.technologie);
    }

    res.json({
      success: true,
      data: { parent: site.parentTransmission, aval, amont, liaisonDuSite: site.typeLiaison ?? null, technosCoupees },
    });
  } catch (err) { next(err); }
}

/**
 * Champs que le formulaire envoie sous une forme que la base refuse. Appliqué à
 * la création ET à la modification : le défaut n'apparaissait qu'à
 * l'enregistrement d'un site portant déjà une date de mise en service, sans que
 * le message (« Données invalides ») dise quel champ était en cause.
 */
function normaliserChampsFormulaire(data: Record<string, unknown>): void {
  if ('dateMiseEnService' in data) data.dateMiseEnService = dateMiseEnService(data.dateMiseEnService);
  // Chaîne vide = pas de nature : stocker '' fausserait les filtres par type.
  if ('typeSite' in data) data.typeSite = texteOuNull(data.typeSite);
  // Chaîne vide du formulaire = « sans zone », pas une clé étrangère vide.
  if ('zoneMaintenanceId' in data) data.zoneMaintenanceId = texteOuNull(data.zoneMaintenanceId);
}

/**
 * Modèle de cuve d'un site, tel qu'il sera APRÈS l'enregistrement : vérifie
 * qu'on n'attribue pas un modèle inconnu ou désactivé, et aligne la capacité
 * du site sur celle du modèle - c'est elle que lisent le plan de livraison et
 * le contrôle « stock supérieur à la capacité ». Une capacité envoyée par le
 * formulaire ne l'emporte jamais sur celle du modèle.
 */
async function appliquerModeleCuve(data: Record<string, unknown>, actuel: string | null): Promise<void> {
  if ('modeleCuveId' in data) data.modeleCuveId = texteOuNull(data.modeleCuveId);
  const apres = ('modeleCuveId' in data ? data.modeleCuveId : actuel) as string | null;
  if (!apres) return;
  const m = await prisma.modeleCuve.findUnique({ where: { id: apres }, select: { nom: true, isActive: true, capaciteLitres: true } });
  if (!m) throw new AppError('Modèle de cuve introuvable.', 422);
  if (!m.isActive && apres !== actuel) {
    throw new AppError(`Le modèle de cuve « ${m.nom} » est désactivé : il ne peut plus être attribué.`, 422);
  }
  data.cuveVolumeLitres = m.capaciteLitres;
}

export async function createSite(req: Request, res: Response, next: NextFunction) {
  try {
    // marqueGE ne vit pas sur le site : extraite du corps, posée sur le GE n°1.
    const marqueGE = (req.body as { marqueGE?: string }).marqueGE;
    // Liste blanche stricte (mêmes champs que updateSite) : jamais isActive/
    // createdAt/relations arbitraires injectés à la création.
    const data = pick<Prisma.SiteUncheckedCreateInput>(req.body, [
      'nom', 'code', 'region', 'ville', 'adresse', 'latitude', 'longitude',
      'powerConfig', 'statutGE', 'puissanceGEkva', 'lotId', 'lotSolaireId', 'typePylone', 'typeSite', 'dateMiseEnService',
      'hasClimatiseur', 'hasExtincteurs', 'accesPickup', 'cuveVolumeLitres', 'formeCuve',
      'cuveDimensions', 'cuveLongueurCm', 'cuveLargeurCm', 'cuveHauteurCm', 'cuveDiametreCm', 'hasGardien', 'gardiennageNuitSeulement', 'societeGardiennage', 'telephoneSite', 'gardiennagePrestataireId',
      'parentTransmissionId', 'typeLiaison', 'nodeId', 'modeleCuveId', 'zoneMaintenanceId',
    ]);
    normaliserChampsFormulaire(data);
    await appliquerModeleCuve(data, null);
    if (!data.nom || !data.code || !data.region || !data.powerConfig) {
      throw new AppError('Nom, code, région et configuration énergie sont requis.', 400);
    }
    // Le rôle du GE découle de la configuration (voir coherenceEnergie).
    data.statutGE = roleVerifie(data.powerConfig as PowerConfig, data.statutGE);
    // Éligibilité solaire : un lot solaire ne peut porter qu'un site hybride
    // ou solaire (config avec panneaux). Le rattachement passif (lotId) reste
    // libre — un site peut être dans les deux à la fois.
    if (data.lotSolaireId && !estConfigSolaire(data.powerConfig as PowerConfig)) {
      throw new AppError('Seuls les sites hybrides ou solaires sont éligibles au contrat solaire.', 422);
    }
    const site = await prisma.site.create({ data: data as Prisma.SiteUncheckedCreateInput });
    // Crée automatiquement le GE n°1 si le site a un GE (cohérence avec la table dédiée).
    if (site.statutGE !== 'PAS_DE_GE') {
      await prisma.groupeElectrogene.create({
        data: {
          siteId: site.id, numero: 1, puissanceKva: site.puissanceGEkva, statut: site.statutGE,
          marque: marqueGE?.trim() ? marqueGE.trim() : null, isActive: true,
        },
      });
    }
    await auditLog(req.user!.id, 'CREATE', 'sites', site.id, req.body, req);
    await cacheService.invalidate('sites:geojson*');
    res.status(201).json({ success: true, data: site });
  } catch (err) { next(err); }
}

export async function updateSite(req: Request, res: Response, next: NextFunction) {
  try {
    const site = await prisma.site.findUnique({ where: { id: req.params.id } });
    if (!site) throw new AppError('Site introuvable', 404);
    // Liste blanche : jamais de isActive/createdAt/marqueGE arbitraires ici.
    const data = pick<Prisma.SiteUncheckedUpdateInput>(req.body, [
      'nom', 'code', 'region', 'ville', 'adresse', 'latitude', 'longitude',
      'powerConfig', 'statutGE', 'puissanceGEkva', 'lotId', 'lotSolaireId', 'typePylone', 'typeSite', 'dateMiseEnService',
      'hasClimatiseur', 'hasExtincteurs', 'accesPickup', 'cuveVolumeLitres', 'formeCuve',
      'cuveDimensions', 'cuveLongueurCm', 'cuveLargeurCm', 'cuveHauteurCm', 'cuveDiametreCm', 'hasGardien', 'gardiennageNuitSeulement', 'societeGardiennage', 'telephoneSite', 'gardiennagePrestataireId',
      'parentTransmissionId', 'typeLiaison', 'nodeId', 'modeleCuveId', 'zoneMaintenanceId',
    ]);
    if (Object.keys(data).length === 0) throw new AppError('Aucun champ modifiable fourni.', 400);
    normaliserChampsFormulaire(data);
    await appliquerModeleCuve(data, site.modeleCuveId);
    // Éligibilité solaire (voir createSite) : on juge sur l'état APRÈS mise à
    // jour — le lot solaire et la config peuvent changer dans la même requête.
    // Vaut aussi quand on retire le photovoltaïque d'un site déjà solaire :
    // il faut d'abord le détacher du lot solaire.
    const configApres = (data.powerConfig as PowerConfig | undefined) ?? site.powerConfig;
    // Le rôle du GE suit la configuration. Une requête qui ne touche ni l'un ni
    // l'autre laisse la fiche telle quelle : rien ne se corrige en silence.
    if ('powerConfig' in data || 'statutGE' in data) {
      data.statutGE = roleVerifie(configApres, data.statutGE as string | undefined);
    }
    const lotSolaireApres = 'lotSolaireId' in data ? data.lotSolaireId : site.lotSolaireId;
    if (lotSolaireApres && !estConfigSolaire(configApres)) {
      throw new AppError(
        'lotSolaireId' in data
          ? 'Seuls les sites hybrides ou solaires sont éligibles au contrat solaire.'
          : 'Ce site est rattaché à un lot solaire : détachez-le avant de retirer sa configuration solaire.',
        422,
      );
    }
    // Topologie : un parent de transmission ne doit jamais créer de cycle.
    if (typeof data.parentTransmissionId === 'string' && data.parentTransmissionId) {
      await assertSansCycle(site.id, data.parentTransmissionId);
    }
    const updated = await prisma.site.update({ where: { id: req.params.id }, data });
    await auditLog(req.user!.id, 'UPDATE', 'sites', site.id, { after: data }, req);
    await cacheService.invalidate('sites:geojson*');
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

/**
 * Remplace la liste des groupes électrogènes d'un site (upsert par numéro,
 * désactivation des GE retirés — sans suppression pour préserver l'historique
 * des relevés). Synchronise le « GE principal » du site (statut/puissance) sur
 * le GE #1, utilisé par le calcul de stock et les listes.
 */
export async function replaceSiteGroupes(req: Request, res: Response, next: NextFunction) {
  try {
    const siteId = req.params.id;
    const site = await prisma.site.findUnique({ where: { id: siteId }, select: { id: true, powerConfig: true } });
    if (!site) throw new AppError('Site introuvable', 404);

    const groupes = (Array.isArray(req.body) ? req.body : req.body?.groupes) as
      | Array<{ numero: number; puissanceKva?: number; statut?: string; marque?: string }>
      | undefined;
    if (!Array.isArray(groupes)) throw new AppError('Liste de groupes électrogènes attendue.', 422);

    // Tout est vérifié AVANT la première écriture : une liste refusée à moitié
    // laissait les premiers groupes déjà modifiés.
    const numeros: number[] = [];
    for (const g of groupes) {
      const numero = Number(g.numero);
      if (!Number.isInteger(numero) || numero < 1) throw new AppError('Numéro de GE invalide.', 422);
      if (numeros.includes(numero)) throw new AppError(`Numéro de GE en double : ${numero}.`, 422);
      numeros.push(numero);
    }
    const role = roleGE(site.powerConfig);
    if (!groupes.length && role !== 'PAS_DE_GE') {
      throw new AppError('La configuration énergie de ce site comporte un groupe électrogène : déclarez-le, ou changez la configuration.', 422);
    }
    const premier = Math.min(...numeros);
    const roles = groupes.map((g) => roleGroupeVerifie(site.powerConfig, Number(g.numero) === premier, g.statut));
    for (const [i, g] of groupes.entries()) {
      const numero = Number(g.numero);
      const statut = roles[i];
      const puissanceKva = Number(g.puissanceKva) || 0;
      const marque = g.marque?.trim() ? g.marque.trim() : null;
      await prisma.groupeElectrogene.upsert({
        where: { siteId_numero: { siteId, numero } },
        create: { siteId, numero, puissanceKva, statut, marque, isActive: true },
        update: { puissanceKva, statut, marque, isActive: true },
      });
    }
    // GE retirés → désactivés (historique préservé).
    await prisma.groupeElectrogene.updateMany({
      where: { siteId, isActive: true, numero: { notIn: numeros } },
      data: { isActive: false },
    });

    // Synchronise le GE principal du site (compat stock/listes/filtres).
    const principal = groupes.find((g) => Number(g.numero) === premier);
    await prisma.site.update({
      where: { id: siteId },
      data: { statutGE: role, puissanceGEkva: Number(principal?.puissanceKva) || 0 },
    });

    await auditLog(req.user!.id, 'UPDATE', 'sites', siteId, { groupes }, req);
    await cacheService.invalidate('sites:geojson*');
    const data = await prisma.groupeElectrogene.findMany({ where: { siteId, isActive: true }, orderBy: { numero: 'asc' } });
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function deleteSite(req: Request, res: Response, next: NextFunction) {
  try {
    const site = await prisma.site.findUnique({ where: { id: req.params.id } });
    if (!site) throw new AppError('Site introuvable', 404);
    await prisma.site.update({ where: { id: req.params.id }, data: { isActive: false } });
    await auditLog(req.user!.id, 'DELETE', 'sites', site.id, {}, req);
    await cacheService.invalidate('sites:geojson*');
    res.json({ success: true, message: 'Site désactivé' });
  } catch (err) { next(err); }
}

/** Modèle xlsx d'import (en-têtes + une ligne d'exemple). */
export async function sitesImportTemplate(_req: Request, res: Response, next: NextFunction) {
  try {
    const buffer = await buildXlsx('Sites', IMPORT_COLUMNS, [
      {
        code: 'MAR-001', nom: 'Site Exemple', region: 'Maritime', ville: 'Lomé',
        adresse: 'Quartier X', latitude: 6.1725, longitude: 1.2314,
        powerConfig: 'CEET_GE', statutGE: 'GE_SECOURS', puissanceGEkva: 100, lot: 'LOT-01',
        typePylone: 'GREENFIELD', hasClimatiseur: 'oui', hasExtincteurs: 'oui',
        cuveVolumeLitres: 2000, formeCuve: 'CYLINDRE_COUCHE', cuveDimensions: '2m x 1m x 1m',
        // Dimensions INTERNES en cm : cylindre couché = diamètre + longueur ; rectangulaire = longueur + largeur + hauteur.
        cuveLongueurCm: 255, cuveLargeurCm: '', cuveHauteurCm: '', cuveDiametreCm: 100,
        puissanceGE2: '', statutGE2: '', // remplir pour un 2e GE (ex: 100 / GE_SECOURS)
        hasGardien: 'oui', gardiennageNuitSeulement: 'non', societeGardiennage: 'SECURITOGO', telephoneSite: '+228 90 00 00 00',
        marqueGE: 'CATERPILLAR', marqueGE2: '',
        nodeId: '2848', // identifiant eNodeB OSS (615-03-Macro-2848)
      },
    ]);
    setXlsxHeaders(res, 'modele_import_sites.xlsx');
    res.send(buffer);
  } catch (err) { next(err); }
}

/**
 * Import en masse de sites depuis un .xlsx. Upsert par `code` :
 * code existant → mise à jour, sinon création. Renvoie un récapitulatif.
 */
export async function importSites(req: Request, res: Response, next: NextFunction) {
  try {
    if (!req.file) throw new AppError('Aucun fichier reçu : sélectionnez un fichier à importer.', 400);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(req.file.buffer as unknown as ArrayBuffer, {
      // Les nœuds de présentation (styles, images, mises en forme) représentent
      // l'essentiel de la mémoire d'un .xlsx : 10 Mo de fichier donnaient
      // 300-600 Mo de heap pour un conteneur limité à 1 Go.
      ignoreNodes: ['dataValidations', 'drawing', 'hyperlinks', 'picture', 'styles', 'conditionalFormatting'],
    });
    const ws = wb.worksheets[0];
    if (!ws || ws.rowCount < 2) throw new AppError('Fichier vide ou sans données.', 400);

    // En-têtes (ligne 1) → index de colonne par champ Site.
    const colByField: Record<string, number> = {};
    ws.getRow(1).eachCell((cell, col) => {
      const field = HEADER_ALIASES[norm(String(cell.value ?? ''))];
      if (field) colByField[field] = col;
    });
    if (colByField.code == null) {
      throw new AppError('Colonne "code" introuvable. Utilisez le modèle d\'import.', 422);
    }

    // Tous les sites existants en UNE requête (clé : code) — l'import faisait
    // 5 à 6 allers-retours SQL par ligne, soit ~90 s et un état à moitié
    // importé en cas d'échec à 5 000 sites.
    const tousSites = await prisma.site.findMany({ select: { id: true, code: true, modeleCuveId: true, powerConfig: true, puissanceGEkva: true } });
    const codesExistants = new Map(tousSites.map((x) => [x.code, x]));

    const POWER = Object.values(PowerConfig) as string[];
    const STATUT = Object.values(StatutGE) as string[];
    // Résolution tolérante des enums/référentiels (insensible casse/accents/tirets).
    // Types de pylône : référentiel éditable — accepté par code OU par libellé.
    const typesPylone = await prisma.typePyloneRef.findMany();
    const pyloneByNorm = new Map<string, string>();
    for (const t of typesPylone) {
      pyloneByNorm.set(norm(t.code), t.code);
      pyloneByNorm.set(norm(t.libelle), t.code);
    }
    const formeByNorm = new Map((Object.values(FormeCuve) as string[]).map((v) => [norm(v), v]));
    // Modèles de cuve, reconnus par leur nom (« Cuve 5000 L »).
    const modelesCuve = await prisma.modeleCuve.findMany({ select: { id: true, nom: true, isActive: true, capaciteLitres: true } });
    const modeleByNorm = new Map(modelesCuve.map((m) => [norm(m.nom), m]));
    const modeleById = new Map(modelesCuve.map((m) => [m.id, m]));
    const zonesMaint = await prisma.zoneMaintenance.findMany({ select: { id: true, nom: true } });
    const zoneByNorm = new Map(zonesMaint.map((z) => [norm(z.nom), z.id]));
    const TRUE_SET = new Set(['1', 'oui', 'true', 'vrai', 'x', 'yes', 'y']);
    const toBool = (s: string) => TRUE_SET.has(norm(s));
    /** « 2022-10-03 » ou « 3-oct.-22 » → Date ; tout le reste → null. */
    const MOIS_FR: Record<string, number> = {
      janv: 1, fevr: 2, mars: 3, avr: 4, mai: 5, juin: 6,
      juil: 7, aout: 8, sept: 9, oct: 10, nov: 11, dec: 12,
    };
    const dateOrNull = (v: string): Date | null => {
      const t = v.trim();
      if (!t) return null;
      const iso = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (iso) return new Date(Date.UTC(+iso[1], +iso[2] - 1, +iso[3]));
      const fr = t.match(/^(\d{1,2})[-/\s]([^\s\-/.]+)\.?[-/\s](\d{2,4})$/);
      if (!fr) return null;
      const mois = MOIS_FR[norm(fr[2])];
      if (!mois) return null;
      let an = Number(fr[3]);
      // Pivot à 70 : les plus anciens sites du parc datent de juin 1999.
      if (an < 100) an += an >= 70 ? 1900 : 2000;
      const d = new Date(Date.UTC(an, mois - 1, Number(fr[1])));
      return Number.isNaN(d.getTime()) ? null : d;
    };

    // Préchargement des lots pour résoudre le rattachement (par code, puis nom).
    const lots = await prisma.lot.findMany({ select: { id: true, code: true, nom: true } });
    const lotByKey = new Map<string, string>();
    for (const l of lots) {
      lotByKey.set(norm(l.code), l.id);
      lotByKey.set(norm(l.nom), l.id);
    }
    const cellText = (row: ExcelJS.Row, field: string): string => {
      const col = colByField[field];
      if (col == null) return '';
      // Cellule date (export de la plateforme, ou fichier réenregistré par
      // Excel) : son `.text` serait « Wed Jan 01 2014 … », illisible ensuite.
      const v = row.getCell(col).value;
      if (v instanceof Date) return v.toISOString().slice(0, 10);
      return String(row.getCell(col).text ?? '').trim();
    };
    const numOrNull = (v: string): number | null => (v === '' || Number.isNaN(Number(v)) ? null : Number(v));

    const results = { total: 0, created: 0, updated: 0, errors: [] as { ligne: number; code: string; message: string }[] };

    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const code = cellText(row, 'code');
      // Ligne entièrement vide → on ignore.
      if (!code && !cellText(row, 'nom')) continue;
      results.total++;
      try {
        if (!code) throw new Error('Colonne « Code » vide');
        const nom = cellText(row, 'nom');
        const region = cellText(row, 'region');
        if (!nom) throw new Error('Colonne « Nom » vide');
        if (!region) throw new Error('Colonne « Région » vide');

        // Cellule vide = configuration inchangée : un fichier sans cette colonne
        // ramenait tous les sites à « CEET + GE ».
        const powerConfig = cellText(row, 'powerConfig') || codesExistants.get(code)?.powerConfig || 'CEET_GE';
        if (!POWER.includes(powerConfig)) throw new Error(`Configuration énergie inconnue « ${powerConfig} » (valeurs acceptées : ${POWER.join(', ')})`);
        // Rôle du GE : déduit de la configuration. Une valeur contradictoire refuse
        // la ligne - on ne devine pas lequel des deux champs est faux.
        const statutGElu = cellText(row, 'statutGE');
        if (statutGElu && !STATUT.includes(statutGElu)) throw new Error(`Statut GE inconnu « ${statutGElu} » (valeurs acceptées : ${STATUT.join(', ')})`);
        const statutGE = roleVerifie(powerConfig as PowerConfig, statutGElu);
        // GE n°2 optionnel, vérifié avant toute écriture de la ligne.
        const statutGE2lu = cellText(row, 'statutGE2');
        const puissGE2 = numOrNull(cellText(row, 'puissanceGE2'));
        if (statutGE2lu && !STATUT.includes(statutGE2lu)) throw new Error(`statutGE2 invalide « ${statutGE2lu} » (attendu : ${STATUT.join(', ')})`);
        const sansGE2 = statutGE2lu === 'PAS_DE_GE' || (!statutGE2lu && (puissGE2 == null || (statutGE === 'PAS_DE_GE' && puissGE2 === 0)));
        const statutGE2 = sansGE2 ? null : roleGroupeVerifie(powerConfig as PowerConfig, false, statutGE2lu);

        // Rattachement au lot (optionnel). Colonne vide → lotId inchangé (préservé en update).
        let lotId: string | undefined;
        const lotRef = cellText(row, 'lot');
        if (lotRef) {
          lotId = lotByKey.get(norm(lotRef));
          if (!lotId) throw new Error(`lot introuvable « ${lotRef} » (code de lot attendu)`);
        }

        // Infrastructure (toutes optionnelles). Colonne vide → champ préservé en update.
        let typePylone: string | undefined;
        const tp = cellText(row, 'typePylone');
        if (tp) {
          const found = pyloneByNorm.get(norm(tp));
          if (!found) throw new Error(`type pylône inconnu « ${tp} » (gérez la liste dans Administration → Types de pylône)`);
          typePylone = found;
        }
        let formeCuve: FormeCuve | undefined;
        const fc = cellText(row, 'formeCuve');
        if (fc) {
          const found = formeByNorm.get(norm(fc));
          if (!found) throw new Error(`forme cuve invalide « ${fc} » (Rectangulaire ou Cylindre couché)`);
          formeCuve = found as FormeCuve;
        }
        const cuveVol = numOrNull(cellText(row, 'cuveVolumeLitres'));
        const cuveDim = cellText(row, 'cuveDimensions');
        // Modèle de cuve : cellule vide = rattachement inchangé (on ne détache
        // pas un site par un oubli de colonne). Un site rattaché garde la
        // capacité de son modèle, quelle que soit celle du fichier.
        const existant = codesExistants.get(code) ?? null;
        let modeleCuveId: string | undefined;
        const mc = cellText(row, 'modeleCuve');
        if (mc) {
          const m = modeleByNorm.get(norm(mc));
          if (!m) throw new Error(`modèle de cuve inconnu « ${mc} » (gérez la liste dans Administration → Modèles de cuve)`);
          if (!m.isActive && m.id !== existant?.modeleCuveId) throw new Error(`modèle de cuve « ${m.nom} » désactivé`);
          modeleCuveId = m.id;
        }
        const modeleApres = modeleById.get(modeleCuveId ?? existant?.modeleCuveId ?? '');
        // Zone : cellule vide = inchangée ; nom inconnu = ligne refusée (pas de
        // zone créée par erreur de frappe - elles se gèrent dans leur écran).
        let zoneMaintenanceId: string | undefined;
        const zm = cellText(row, 'zoneMaintenance');
        if (zm) {
          zoneMaintenanceId = zoneByNorm.get(norm(zm));
          if (!zoneMaintenanceId) throw new Error(`zone de maintenance inconnue « ${zm} » (gérez la liste dans Administration → Zones de maintenance)`);
        }

        const data = {
          nom,
          region,
          ville: cellText(row, 'ville') || null,
          adresse: cellText(row, 'adresse') || null,
          latitude: numOrNull(cellText(row, 'latitude')),
          longitude: numOrNull(cellText(row, 'longitude')),
          powerConfig: powerConfig as PowerConfig,
          statutGE,
          puissanceGEkva: statutGE === 'PAS_DE_GE' ? 0
            : numOrNull(cellText(row, 'puissanceGEkva'))
              // Colonne absente du fichier = puissance inchangée, comme les autres champs.
              ?? (colByField.puissanceGEkva == null ? Number(existant?.puissanceGEkva ?? 0) : 0),
          lotId,
          typePylone,
          formeCuve,
          cuveVolumeLitres: modeleApres ? modeleApres.capaciteLitres : cuveVol,
          cuveDimensions: cuveDim || null,
          ...(modeleCuveId ? { modeleCuveId } : {}),
          ...(zoneMaintenanceId ? { zoneMaintenanceId } : {}),
          // Booléens : seulement si la colonne existe (sinon on préserve l'existant).
          ...(colByField.hasClimatiseur != null ? { hasClimatiseur: toBool(cellText(row, 'hasClimatiseur')) } : {}),
          ...(colByField.hasExtincteurs != null ? { hasExtincteurs: toBool(cellText(row, 'hasExtincteurs')) } : {}),
          ...(colByField.hasGardien != null ? { hasGardien: toBool(cellText(row, 'hasGardien')) } : {}),
          ...(colByField.gardiennageNuitSeulement != null ? { gardiennageNuitSeulement: toBool(cellText(row, 'gardiennageNuitSeulement')) } : {}),
          ...(colByField.societeGardiennage != null ? { societeGardiennage: cellText(row, 'societeGardiennage') || null } : {}),
          ...(colByField.telephoneSite != null ? { telephoneSite: cellText(row, 'telephoneSite') || null } : {}),
          // Mise en service : ISO (2022-10-03) ou français abrégé (3-oct.-22),
          // les deux circulant dans les fichiers d'exploitation. Illisible =
          // champ laissé tel quel, jamais une date approximative.
          ...(colByField.dateMiseEnService != null
            ? { dateMiseEnService: dateOrNull(cellText(row, 'dateMiseEnService')) } : {}),
          ...(colByField.typeSite != null ? { typeSite: cellText(row, 'typeSite') || null } : {}),
          // Dimensions internes de la cuve (cm) — conversion hauteur → litres.
          ...(colByField.cuveLongueurCm != null ? { cuveLongueurCm: numOrNull(cellText(row, 'cuveLongueurCm')) } : {}),
          ...(colByField.cuveLargeurCm != null ? { cuveLargeurCm: numOrNull(cellText(row, 'cuveLargeurCm')) } : {}),
          ...(colByField.cuveHauteurCm != null ? { cuveHauteurCm: numOrNull(cellText(row, 'cuveHauteurCm')) } : {}),
          ...(colByField.cuveDiametreCm != null ? { cuveDiametreCm: numOrNull(cellText(row, 'cuveDiametreCm')) } : {}),
          // NodeID OSS (rapprochement de la détection automatique des coupures).
          ...(colByField.nodeId != null ? { nodeId: cellText(row, 'nodeId') || null } : {}),
          isActive: true,
        };

        // Préchargé en une requête (voir `codesExistants`) : un findUnique par
      // ligne, c'était 800 allers-retours pour un import de parc.
      const existing = codesExistants.get(code) ?? null;
        let siteId: string;
        if (existing) {
          const upd = await prisma.site.update({ where: { code }, data });
          siteId = upd.id;
          results.updated++;
        } else {
          const cre = await prisma.site.create({ data: { ...data, code } });
          siteId = cre.id;
          // Ajouté à l'index : un même code répété plus bas dans le fichier doit
          // être traité comme une mise à jour, pas comme une seconde création.
          codesExistants.set(code, { id: cre.id, code, modeleCuveId: cre.modeleCuveId, powerConfig: cre.powerConfig, puissanceGEkva: cre.puissanceGEkva });
          results.created++;
        }
        // Synchronise le GE n°1 depuis statut/puissance (table dédiée).
        if (data.statutGE !== 'PAS_DE_GE') {
          await prisma.groupeElectrogene.upsert({
            where: { siteId_numero: { siteId, numero: 1 } },
            create: { siteId, numero: 1, puissanceKva: data.puissanceGEkva, statut: data.statutGE, isActive: true, marque: cellText(row, 'marqueGE') || null },
            update: { puissanceKva: data.puissanceGEkva, statut: data.statutGE, isActive: true,
              ...(colByField.marqueGE != null ? { marque: cellText(row, 'marqueGE') || null } : {}) },
          });
        } else {
          await prisma.groupeElectrogene.updateMany({ where: { siteId, isActive: true }, data: { isActive: false } });
        }
        // GE n°2 optionnel (colonnes puissanceGE2 / statutGE2).
        if (statutGE2) {
          await prisma.groupeElectrogene.upsert({
            where: { siteId_numero: { siteId, numero: 2 } },
            create: { siteId, numero: 2, puissanceKva: puissGE2 ?? 0, statut: statutGE2, isActive: true, marque: cellText(row, 'marqueGE2') || null },
            update: { puissanceKva: puissGE2 ?? 0, statut: statutGE2, isActive: true,
              ...(colByField.marqueGE2 != null ? { marque: cellText(row, 'marqueGE2') || null } : {}) },
          });
        } else if (colByField.statutGE2 != null || colByField.puissanceGE2 != null) {
          // Colonnes présentes mais vides = pas de second groupe ; colonnes
          // absentes = on ne touche pas à celui qui est enregistré.
          await prisma.groupeElectrogene.updateMany({ where: { siteId, numero: 2 }, data: { isActive: false } });
        }
      } catch (e) {
        results.errors.push({ ligne: r, code, message: e instanceof Error ? e.message : 'Erreur inconnue' });
      }
    }

    await auditLog(req.user!.id, 'CREATE', 'sites', 'bulk-import', { fichier: req.file.originalname, ...results }, req);
    await cacheService.invalidate('sites:geojson*');
    res.json({ success: true, data: results });
  } catch (err) { next(err); }
}


/**
 * RANG D'ANCIENNETÉ du site : 1 = le plus ancien du parc.
 *
 * Calculé sur TOUT le parc, jamais sur la page affichée. Un numéro qui change
 * quand on trie par nom ou qu'on passe à la page suivante n'est pas une
 * numérotation, c'est un compteur de lignes - et il ne vaut rien dans un export
 * qu'on rapproche d'un autre.
 *
 * Les sites sans date de mise en service n'ont PAS de rang : on ne leur invente
 * pas une ancienneté. Départage par code à date égale, pour que deux exports
 * successifs donnent le même numéro au même site.
 */
function rangsAnciennete(): Promise<Map<string, number>> {
  return memo('sites:rangs-anciennete', 60_000, async () => {
    const sites = await prisma.site.findMany({
      where: { isActive: true, dateMiseEnService: { not: null } },
      orderBy: [{ dateMiseEnService: 'asc' }, { code: 'asc' }],
      select: { id: true },
    });
    return new Map(sites.map((s, i) => [s.id, i + 1]));
  });
}

/** GeoJSON pour Leaflet — avec mise en cache Redis 5min */
export async function getSitesGeoJSON(req: Request, res: Response, next: NextFunction) {
  try {
    // ── Vue TRANSPORTEUR : la carte de SES livraisons, données minimales ──
    // Le transporteur a besoin de LOCALISER les sites à servir (itinéraire),
    // pas de l'état d'exploitation. Les niveaux de cuve, autonomies et dates
    // de rupture révèlent où se trouve le carburant — exactement l'information
    // qu'on ne met pas entre toutes les mains. L'info-bulle se limite donc au
    // site et à ce que SON plan prévoit encore d'y déposer.
    if (req.user!.role === 'TRANSPORTEUR') {
      const me = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { prestataireId: true } });
      if (!me?.prestataireId) throw new AppError("Votre compte n'est rattaché à aucun transporteur", 403);

      const lignes = await prisma.ligneLivraison.findMany({
        where: {
          statut: { in: ['PREVU', 'PARTIEL'] },
          bonLivraison: { transporteurId: me.prestataireId, statut: { not: 'ANNULE' }, isBrouillon: false, dateCloture: null },
          site: { isActive: true, latitude: { not: null }, longitude: { not: null } },
        },
        select: {
          volumePrevuLitres: true,
          depotages: { select: { volumeLitres: true } },
          bonLivraison: { select: { numeroBL: true, immatriculation: true } },
          site: { select: { id: true, nom: true, code: true, region: true, latitude: true, longitude: true } },
        },
      });

      type SiteLite = (typeof lignes)[number]['site'];
      type Livraison = { immatriculation: string; numeroBL: string; restant: number };
      const parSite = new Map<string, { site: SiteLite; aLivrer: number; bls: Set<string>; livraisons: Livraison[] }>();
      for (const l of lignes) {
        const livre = l.depotages.reduce((t, d) => t + Number(d.volumeLitres), 0);
        const restant = Math.max(0, Number(l.volumePrevuLitres) - livre);
        if (restant <= 0.5) continue; // ligne soldée : plus rien à y déposer
        const a = parSite.get(l.site.id) ?? { site: l.site, aLivrer: 0, bls: new Set<string>(), livraisons: [] };
        a.aLivrer += restant;
        a.bls.add(l.bonLivraison.numeroBL);
        // Détail PAR CAMION : plusieurs camions du même transporteur peuvent
        // desservir le même site — la carte doit dire lequel apporte quoi.
        a.livraisons.push({
          immatriculation: l.bonLivraison.immatriculation,
          numeroBL: l.bonLivraison.numeroBL,
          restant: Math.round(restant),
        });
        parSite.set(l.site.id, a);
      }

      // Pas de cache : requête petite, propre à l'utilisateur, et le plan
      // change plus vite que les 5 min du cache de la carte interne.
      return res.json({
        type: 'FeatureCollection',
        vue: 'transporteur',
        features: [...parSite.values()].map(({ site, aLivrer, bls, livraisons }) => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [Number(site.longitude), Number(site.latitude)] },
          properties: {
            id: site.id, nom: site.nom, code: site.code, region: site.region,
            // Champs requis par le type SiteFeature, neutralisés : rien de
            // l'exploitation ne sort sur cette vue.
            statutGE: '', powerConfig: '', puissanceGEkva: 0, hasStock: false, niveauStock: 'NA',
            aLivrerLitres: Math.round(aLivrer),
            numerosBL: [...bls].sort(),
            camions: [...new Set(livraisons.map((x) => x.immatriculation))].sort(),
            livraisons: livraisons.sort((x, y) => x.immatriculation.localeCompare(y.immatriculation)),
          },
        })),
      });
    }

    // Même périmètre que la liste des sites : un utilisateur rattaché à un
    // prestataire ne voit sur la carte QUE les sites des lots de sa société.
    // Le cache est décliné par périmètre pour ne jamais servir la carte
    // restreinte d'un prestataire à un interne (ni l'inverse).
    const perimetre = await sitePerimetre(req.user!.id);
    const restreint = Object.keys(perimetre).length > 0;
    const me = restreint ? await prisma.user.findUnique({ where: { id: req.user!.id }, select: { prestataireId: true } }) : null;
    const cacheKey = me?.prestataireId ? `sites:geojson:p:${me.prestataireId}` : 'sites:geojson';
    const cached = await cacheService.get(cacheKey);
    if (cached) return res.json(cached);

    const sites = await prisma.site.findMany({
      where: {
        isActive: true, latitude: { not: null }, longitude: { not: null },
        ...perimetre,
      },
      select: { id: true, nom: true, code: true, region: true, statutGE: true, powerConfig: true, puissanceGEkva: true, latitude: true, longitude: true },
    });

    // Dernier niveau de cuve (relevé GE) par site → présence + niveau d'alerte stock.
    const releves = await prisma.releveEnergie.findMany({
      where: { source: 'GE', volumeGasoilLitres: { not: null } },
      orderBy: { dateReleve: 'desc' },
      select: { siteId: true, volumeGasoilLitres: true, dateReleve: true },
    });
    const stockMap = new Map<string, number>();
    // DATE DE LA MESURE, indispensable dans l'info-bulle : sans elle, un niveau
    // relevé il y a six mois se lit comme s'il datait d'aujourd'hui. La
    // prévision n'en fournit pas pour les sites qu'elle ne sait pas projeter -
    // c'est-à-dire précisément les plus anciens.
    const dateMap = new Map<string, Date>();
    for (const r of releves) {
      if (stockMap.has(r.siteId)) continue;
      stockMap.set(r.siteId, Number(r.volumeGasoilLitres));
      dateMap.set(r.siteId, r.dateReleve);
    }
    const gp = geParams();

    // Dernier dépotage par site (volume + date).
    const siteIds = sites.map((s) => s.id);
    const lastDepots = siteIds.length
      ? await prisma.depotage.findMany({
          where: { siteId: { in: siteIds } },
          orderBy: { dateDepotage: 'desc' },
          distinct: ['siteId'],
          select: { siteId: true, volumeLitres: true, dateDepotage: true },
        })
      : [];
    const depotMap = new Map(lastDepots.map((d) => [d.siteId, d]));

    // Prévision par site (stock estimé à date, autonomie, rupture, tendance) — mémoïsée.
    const forecasts = await forecastSites({ all: true });
    const fcMap = new Map(forecasts.map((f) => [f.siteId, f]));

    const geojson = {
      type: 'FeatureCollection',
      features: sites.map(site => {
        const rawStock = stockMap.has(site.id) ? stockMap.get(site.id)! : null;
        const fc = fcMap.get(site.id);
        // Niveau d'alerte (couleur marqueur + filtre) basé sur le stock ESTIMÉ à date,
        // avec repli sur la dernière jauge mesurée si aucune prévision.
        const stockRef = fc ? fc.stockActuel : rawStock;
        const niveau = calculerStockSite(site, stockRef != null ? { volumeGasoilLitres: stockRef } : null, gp, fc?.fondCuve ?? 0);
        return {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [Number(site.longitude), Number(site.latitude)] },
          properties: {
            id: site.id, nom: site.nom, code: site.code, region: site.region,
            statutGE: site.statutGE, powerConfig: site.powerConfig,
            puissanceGEkva: Number(site.puissanceGEkva),
            hasStock: rawStock != null,
            // `null` et non 0 : un site jamais relevé n'a pas une cuve vide,
            // il n'a pas de mesure. L'info-bulle doit pouvoir les distinguer.
            stockLitres: rawStock != null ? Math.round(rawStock) : null,
            niveauStock: niveau.niveauAlerte, // OK / FAIBLE / CRITIQUE / VIDE / NA (sur l'estimation)
            // Estimation à date (prévision) — null si site sans GE / sans données exploitables.
            derniereMesure: fc?.derniereMesure ?? dateMap.get(site.id)?.toISOString() ?? null,
            stockEstime: fc ? fc.stockActuel : null,
            fondCuve: fc?.fondCuve ?? null,
            autonomieJours: fc?.autonomieJours ?? null,
            dateRupture: fc?.dateRupture ?? null,
            tendance: fc?.tendance ?? null,
            // Source de l'estimation : l'info-bulle doit dire si le chiffre est
            // mesuré ou supposé (même code couleur que la page Réappro).
            sourceConso: fc?.source ?? null,
            heuresGEJour: fc?.heuresGEJour ?? null,
            // Dernier dépotage.
            dernierDepotageVol: depotMap.has(site.id) ? Number(depotMap.get(site.id)!.volumeLitres) : null,
            dernierDepotageDate: depotMap.get(site.id)?.dateDepotage.toISOString() ?? null,
          },
        };
      }),
    };

    await cacheService.set(cacheKey, geojson, 300); // 5 min
    res.json(geojson);
  } catch (err) { next(err); }
}

/** Stock actuel d'un site (dernier relevé gasoil) */
export async function getSiteStock(req: Request, res: Response, next: NextFunction) {
  try {
    await assertSiteInPerimetre(req.user!.id, req.params.id);
    const site = await prisma.site.findUnique({ where: { id: req.params.id } });
    if (!site) throw new AppError('Site introuvable', 404);

    // Même état que « Stock carburant ». Cette route ne lisait que le dernier
    // relevé : elle ignorait les livraisons, et affichait 0 L quand ce relevé
    // ne portait pas de niveau de cuve.
    const etat = (await etatsCarburant([site])).get(site.id)!;
    res.json({ success: true, data: etat });
  } catch (err) { next(err); }
}

export async function getSiteMaintenances(req: Request, res: Response, next: NextFunction) {
  try {
    await assertSiteInPerimetre(req.user!.id, req.params.id);
    const { page = '1', limit = '20' } = req.query as Record<string, string>;
    const { data, meta } = await paginate(
      prisma.maintenance,
      { where: { siteId: req.params.id }, orderBy: { datePlanifiee: 'desc' }, include: { technicien: { select: { nom: true, prenom: true } } } },
      { page: parseInt(page), limit: parseInt(limit) }
    );
    res.json({ success: true, data, meta });
  } catch (err) { next(err); }
}

export async function getSiteDepotages(req: Request, res: Response, next: NextFunction) {
  try {
    await assertSiteInPerimetre(req.user!.id, req.params.id);
    const { page = '1', limit = '20' } = req.query as Record<string, string>;
    const { data, meta } = await paginate(
      prisma.depotage,
      { where: { siteId: req.params.id }, orderBy: { dateDepotage: 'desc' } },
      { page: parseInt(page), limit: parseInt(limit) }
    );
    res.json({ success: true, data, meta });
  } catch (err) { next(err); }
}

export async function getSiteIncidents(req: Request, res: Response, next: NextFunction) {
  try {
    await assertSiteInPerimetre(req.user!.id, req.params.id);
    const { page = '1', limit = '20' } = req.query as Record<string, string>;
    const { data, meta } = await paginate(
      prisma.incident,
      { where: { siteId: req.params.id }, orderBy: { dateOuverture: 'desc' } },
      { page: parseInt(page), limit: parseInt(limit) }
    );
    res.json({ success: true, data, meta });
  } catch (err) { next(err); }
}

export async function getSiteReleves(req: Request, res: Response, next: NextFunction) {
  try {
    await assertSiteInPerimetre(req.user!.id, req.params.id);
    const { page = '1', limit = '20', source } = req.query as Record<string, string>;
    const where: Record<string, unknown> = { siteId: req.params.id };
    if (source) where.source = source;
    const { data, meta } = await paginate(
      prisma.releveEnergie,
      { where, orderBy: { dateReleve: 'desc' } },
      { page: parseInt(page), limit: parseInt(limit) }
    );
    res.json({ success: true, data, meta });
  } catch (err) { next(err); }
}

/** Export Excel de la liste des sites (avec filtres identiques à getSites). */
/**
 * Export du parc — MODÈLE DE MISE À JOUR : les colonnes sont exactement celles
 * de l'import (mêmes en-têtes), avec l'état réel des GE (parc actif). Le
 * cycle est donc : exporter → corriger dans Excel → réimporter (upsert par
 * code) — sans jamais reconstruire un fichier à la main.
 */
/**
 * Prestataires passif et actif d'un lot, pour l'export. LES_DEUX vaut pour les
 * deux colonnes ; plusieurs sociétés sur un même périmètre sont toutes citées.
 */
export function prestatairesDuLot(
  assignments: Array<{ scope: string; prestataire: { nom: string } }>,
): { prestatairePassif: string; prestataireActif: string } {
  const noms = (scope: string) => [...new Set(assignments
    .filter((a) => a.scope === scope || a.scope === 'LES_DEUX')
    .map((a) => a.prestataire.nom))].join(' / ');
  return { prestatairePassif: noms('PASSIVE'), prestataireActif: noms('ACTIVE') };
}

export async function exportSites(req: Request, res: Response, next: NextFunction) {
  try {
    const { region, statut_ge, power_config, power_configs, prestataire_id, zone_id, search } = req.query as Record<string, string>;
    const where: Record<string, unknown> = { isActive: true };
    if (region) where.region = region;
    if (search) where.OR = filtreRecherche(search);
    Object.assign(where, filtreZone(zone_id));
    if (statut_ge) where.statutGE = statut_ge;
    if (power_config) where.powerConfig = power_config;
    // Fidélité affichage/export : mêmes filtres que la liste.
    if (power_configs) {
      const liste = power_configs.split(',').map((v) => v.trim())
        .filter((v) => ['CEET_GE', 'CEET_UNIQUEMENT', 'GE_UNIQUEMENT', 'HYBRIDE_GE', 'SOLAIRE_UNIQUEMENT', 'HYBRIDE_CEET_GE'].includes(v));
      if (liste.length) where.powerConfig = { in: liste };
    }
    if (prestataire_id) {
      where.AND = [{
        OR: [
          { lot: { assignments: { some: { prestataireId: prestataire_id } } } },
          { lotSolaire: { assignments: { some: { prestataireId: prestataire_id } } } },
        ],
      }];
    }
    // Superviseur prestataire : il exporte SES sites (mêmes colonnes — aucune
    // donnée financière dans ce fichier), jamais le parc entier.
    Object.assign(where, await sitePerimetre(req.user!.id));

    const sites = await prisma.site.findMany({
      where,
      take: EXPORT_MAX,
      orderBy: { code: 'asc' },
      include: {
        lot: { select: { code: true, assignments: { select: { scope: true, prestataire: { select: { nom: true } } } } } },
        modeleCuve: { select: { nom: true } },
        zoneMaintenance: { select: { nom: true } },
        groupes: { where: { isActive: true }, orderBy: { numero: 'asc' }, select: { numero: true, puissanceKva: true, statut: true, marque: true } },
      },
    });

    await auditLog(req.user!.id, 'EXPORT', 'sites', undefined, { count: sites.length }, req);
    const oui = (b: boolean) => (b ? 'oui' : 'non');
    // Rang d'ancienneté en tête de fichier. Colonne de LECTURE : l'import
    // l'ignore (aucun alias d'en-tête), car elle se déduit de la date de mise
    // en service - la saisir serait ouvrir deux vérités pour un seul fait.
    const rangs = await rangsAnciennete();
    // LE CODE N'EST EXPORTÉ QUE POUR L'ADMIN. C'est la clé de rapprochement de
    // l'import, et l'import est réservé à l'ADMIN : pour tous les autres, ce
    // fichier n'est pas un modèle de mise à jour mais une lecture du parc, où
    // le site se désigne par son nom. Le titre le dit aussi, plutôt que de
    // promettre un aller-retour qu'ils ne peuvent pas faire.
    const estAdmin = req.user!.role === 'ADMIN';
    const colonnes = estAdmin ? IMPORT_COLUMNS : IMPORT_COLUMNS.filter((c) => c.key !== 'code');
    await sendTabular(res, req.params.format, 'sites',
      estAdmin ? 'Parc de sites (modèle de mise à jour - ré-importable)' : 'Parc de sites', [{
      name: 'Sites',
      columns: [
        { header: 'n° ancienneté', key: 'rangAnciennete', width: 13 },
        ...colonnes.flatMap((c) => [
          { header: c.header, key: c.key, width: 16 },
          // Colonnes de LECTURE, comme le rang : l'import les ignore (aucun alias
          // d'en-tête), le prestataire se gère sur le lot, pas sur le site.
          ...(c.key === 'lot' ? [
            { header: 'Prestataire passif', key: 'prestatairePassif', width: 24 },
            { header: 'Prestataire actif', key: 'prestataireActif', width: 24 },
          ] : []),
        ]),
      ],
      rows: sites.map((s) => {
        const ge1 = s.groupes[0];
        const ge2 = s.groupes[1];
        return {
          rangAnciennete: rangs.get(s.id) ?? '',
          code: s.code,
          nom: s.nom,
          region: s.region,
          ville: s.ville ?? '',
          adresse: s.adresse ?? '',
          latitude: s.latitude != null ? Number(s.latitude) : '',
          longitude: s.longitude != null ? Number(s.longitude) : '',
          powerConfig: s.powerConfig,
          statutGE: ge1?.statut ?? s.statutGE,
          puissanceGEkva: ge1 ? Number(ge1.puissanceKva) : Number(s.puissanceGEkva),
          lot: s.lot?.code ?? '',
          ...prestatairesDuLot(s.lot?.assignments ?? []),
          typePylone: s.typePylone ?? '',
          typeSite: s.typeSite ?? '',
          dateMiseEnService: s.dateMiseEnService ? s.dateMiseEnService.toISOString().slice(0, 10) : '',
          hasClimatiseur: oui(s.hasClimatiseur),
          hasExtincteurs: oui(s.hasExtincteurs),
          cuveVolumeLitres: s.cuveVolumeLitres != null ? Number(s.cuveVolumeLitres) : '',
          formeCuve: s.formeCuve ?? '',
          cuveDimensions: s.cuveDimensions ?? '',
          cuveLongueurCm: s.cuveLongueurCm != null ? Number(s.cuveLongueurCm) : '',
          cuveLargeurCm: s.cuveLargeurCm != null ? Number(s.cuveLargeurCm) : '',
          cuveHauteurCm: s.cuveHauteurCm != null ? Number(s.cuveHauteurCm) : '',
          cuveDiametreCm: s.cuveDiametreCm != null ? Number(s.cuveDiametreCm) : '',
          modeleCuve: s.modeleCuve?.nom ?? '',
          zoneMaintenance: s.zoneMaintenance?.nom ?? '',
          puissanceGE2: ge2 ? Number(ge2.puissanceKva) : '',
          statutGE2: ge2?.statut ?? '',
          hasGardien: oui(s.hasGardien),
          gardiennageNuitSeulement: oui(s.gardiennageNuitSeulement),
          societeGardiennage: s.societeGardiennage ?? '',
          telephoneSite: s.telephoneSite ?? '',
          marqueGE: ge1?.marque ?? '',
          marqueGE2: ge2?.marque ?? '',
          nodeId: s.nodeId ?? '',
        };
      }),
    }]);
  } catch (err) { next(err); }
}

/** Planche d'étiquettes QR (site + GE) à imprimer et coller sur place. */
export async function getEtiquettesQr(req: Request, res: Response, next: NextFunction) {
  try {
    const site = await prisma.site.findUnique({
      where: { id: req.params.id },
      select: { id: true, code: true, nom: true, region: true,
        groupes: { where: { isActive: true }, orderBy: { numero: 'asc' }, select: { id: true, numero: true, puissanceKva: true } } },
    });
    if (!site) throw new AppError('Site introuvable', 404);
    await assertSiteInPerimetre(req.user!.id, site.id);
    const pdf = await generateEtiquettesQrPdf({
      site: { id: site.id, code: site.code, nom: site.nom, region: site.region },
      ges: site.groupes.map((g) => ({ id: g.id, numero: g.numero, puissanceKva: Number(g.puissanceKva) })),
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="etiquettes-qr-${site.code}.pdf"`);
    res.send(pdf);
  } catch (err) { next(err); }
}

/**
 * Import de la topologie de transmission depuis un fichier Excel
 * (colonnes : site, parent, type). Rattache chaque site à son amont et pose le
 * type de liaison (FIBER / TN / ML / RTN…). Idempotent : ré-import = mise à jour.
 * Les cycles et les noms introuvables sont ignorés et rapportés, jamais insérés.
 */
export async function importTopologie(req: Request, res: Response, next: NextFunction) {
  try {
    if (!req.file) throw new AppError('Aucun fichier reçu : sélectionnez un fichier à importer.', 400);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(req.file.buffer as unknown as ArrayBuffer, {
      // Les nœuds de présentation (styles, images, mises en forme) représentent
      // l'essentiel de la mémoire d'un .xlsx : 10 Mo de fichier donnaient
      // 300-600 Mo de heap pour un conteneur limité à 1 Go.
      ignoreNodes: ['dataValidations', 'drawing', 'hyperlinks', 'picture', 'styles', 'conditionalFormatting'],
    });
    const ws = wb.worksheets[0];
    if (!ws || ws.rowCount < 2) throw new AppError('Fichier vide ou sans données.', 400);

    // En-têtes tolérants (ligne 1) : site/enfant, parent/amont, type/liaison.
    let colSite = 0, colParent = 0, colType = 0;
    ws.getRow(1).eachCell((cell, col) => {
      const h = norm(String(cell.value ?? ''));
      if (['site', 'enfant', 'nomsite', 'sitename'].includes(h)) colSite = col;
      else if (['parent', 'amont', 'siteparent', 'parenttransmission'].includes(h)) colParent = col;
      else if (['type', 'liaison', 'typeliaison', 'typedeliaison'].includes(h)) colType = col;
    });
    if (!colSite || !colParent) {
      throw new AppError('Colonnes "site" et "parent" requises (colonne "type" optionnelle).', 422);
    }

    const sites = await prisma.site.findMany({
      where: { isActive: true },
      select: { id: true, nom: true, parentTransmissionId: true },
    });
    const parNom = new Map(sites.map((s) => [norm(s.nom), s]));
    // Graphe en mémoire : détection de cycles au fil de l'application des lignes
    // (un aller-retour base par ligne serait inutilement coûteux sur 800 liaisons).
    const parentDe = new Map<string, string | null>(sites.map((s) => [s.id, s.parentTransmissionId]));
    const creeCycle = (enfantId: string, parentId: string): boolean => {
      let cur: string | null = parentId;
      for (let i = 0; i < 200 && cur; i++) {
        if (cur === enfantId) return true;
        cur = parentDe.get(cur) ?? null;
      }
      return false;
    };

    const texte = (row: ExcelJS.Row, col: number): string => {
      const v = row.getCell(col).value as unknown;
      const brut = v && typeof v === 'object' && 'result' in (v as Record<string, unknown>)
        ? (v as { result: unknown }).result : v;
      return String(brut ?? '').trim();
    };
    // Vocabulaire NOC toléré : « RTN HUAWEI » → RTN, « FIBRE/FIBER » → FIBER…
    const normaliseType = (t: string): string | null => {
      const u = t.toUpperCase().replace(/\s+/g, ' ').trim();
      if (!u) return null;
      if (u.startsWith('RTN')) return 'RTN';
      if (u.startsWith('FIB')) return 'FIBER';
      if (u === 'ML' || u.includes('MICROWAVE')) return 'ML';
      if (u.startsWith('TN')) return 'TN';
      return u;
    };

    const sitesIntrouvables: string[] = [];
    const parentsIntrouvables: string[] = [];
    const cyclesIgnores: string[] = [];
    let lignesIncompletes = 0;
    const maj: { id: string; parentId: string; type: string | null }[] = [];

    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const nomSite = texte(row, colSite);
      const nomParent = texte(row, colParent);
      if (!nomSite && !nomParent) continue;
      if (!nomSite || !nomParent) { lignesIncompletes++; continue; }
      const enfant = parNom.get(norm(nomSite));
      if (!enfant) { sitesIntrouvables.push(nomSite); continue; }
      const parent = parNom.get(norm(nomParent));
      if (!parent) { parentsIntrouvables.push(nomParent); continue; }
      if (enfant.id === parent.id || creeCycle(enfant.id, parent.id)) { cyclesIgnores.push(nomSite); continue; }
      parentDe.set(enfant.id, parent.id);
      maj.push({ id: enfant.id, parentId: parent.id, type: colType ? normaliseType(texte(row, colType)) : null });
    }

    // Écritures par lots courts — idempotent, aucune suppression.
    for (let i = 0; i < maj.length; i += 100) {
      await prisma.$transaction(
        maj.slice(i, i + 100).map((m) =>
          prisma.site.update({
            where: { id: m.id },
            data: { parentTransmissionId: m.parentId, ...(m.type ? { typeLiaison: m.type } : {}) },
          })
        )
      );
    }

    await cacheService.invalidate('sites:geojson*');
    await auditLog(req.user!.id, 'UPDATE', 'sites', undefined, {
      topologie: { liaisons: maj.length, sitesIntrouvables: sitesIntrouvables.length, parentsIntrouvables: parentsIntrouvables.length },
    }, req);

    res.json({
      success: true,
      data: {
        liaisons: maj.length,
        sitesIntrouvables: [...new Set(sitesIntrouvables)],
        parentsIntrouvables: [...new Set(parentsIntrouvables)],
        lignesIncompletes,
        cyclesIgnores,
      },
    });
  } catch (err) { next(err); }
}

/**
 * Export de la topologie de transmission : une ligne par liaison site → parent.
 * L'xlsx garde les colonnes site/parent/type de l'import — le fichier exporté
 * est donc directement ré-importable ; le PDF est le même tableau mis en page.
 */
export async function exportTopologie(req: Request, res: Response, next: NextFunction) {
  try {
    const sites = await prisma.site.findMany({
      where: { isActive: true },
      take: EXPORT_MAX,
      select: {
        id: true, nom: true, region: true, typeLiaison: true, parentTransmissionId: true,
        parentTransmission: { select: { nom: true } },
      },
      orderBy: { nom: 'asc' },
    });
    // Nombre de sites directement en aval de chaque site (poids de la liaison).
    const nbAval = new Map<string, number>();
    for (const s of sites) {
      if (s.parentTransmissionId) nbAval.set(s.parentTransmissionId, (nbAval.get(s.parentTransmissionId) ?? 0) + 1);
    }
    const ref = new Map(typesLiaison().map((t) => [t.code, t]));
    const rows = sites
      .filter((s) => s.parentTransmission)
      .map((s) => ({
        site: s.nom,
        parent: s.parentTransmission!.nom,
        type: s.typeLiaison ?? '',
        famille: (s.typeLiaison && ref.get(s.typeLiaison)?.famille) || '',
        constructeur: (s.typeLiaison && ref.get(s.typeLiaison)?.constructeur) || '',
        region: s.region,
        sitesAval: nbAval.get(s.id) ?? 0,
      }));

    await auditLog(req.user!.id, 'EXPORT', 'sites', undefined, { topologie: rows.length }, req);
    await sendTabular(res, req.params.format, 'topologie', 'Topologie de transmission', [{
      name: 'Topologie',
      columns: [
        { header: 'site', key: 'site', width: 26 },
        { header: 'parent', key: 'parent', width: 26 },
        { header: 'type', key: 'type', width: 10 },
        { header: 'famille', key: 'famille', width: 10 },
        { header: 'constructeur', key: 'constructeur', width: 14 },
        { header: 'region', key: 'region', width: 18 },
        { header: 'sitesAval', key: 'sitesAval', width: 10 },
      ],
      rows,
    }], `${rows.length} liaison(s) déclarée(s)`);
  } catch (err) { next(err); }
}
