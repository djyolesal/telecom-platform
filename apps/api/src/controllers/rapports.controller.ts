import { Request, Response, NextFunction } from 'express';
import { startOfMonth, endOfMonth, subMonths, addMonths } from 'date-fns';
import { moisCourt } from '../utils/mois';
import { prisma } from '../config/database';
import { SITES_AVEC_CARBURANT, SITES_SANS_CARBURANT } from '../utils/perimetreCarburant';
import { auditLog } from '../services/audit.service';
import { getNum, dateReferenceTaches } from '../services/settings.service';
import { generateMonthlyReportPdf, MonthlyReportData } from '../services/pdf.service';
import { computeManquants } from '../services/manquants.service';
import { calculerDuParSite, tachesCataloguePassif, StatutTacheMois } from '../services/conformiteTaches.service';
import { bilanCarburant } from '../services/bilanCarburant.service';
import { bilanEnergie } from '../services/bilanEnergie.service';
import { sendTabular } from '../utils/exporter';
import { setXlsxHeaders } from '../utils/excel';
import { buildConformiteXlsx, buildConformitePdf } from '../services/conformiteExport.service';
import { geReliabilityByMarque } from '../services/geReliability.service';
import { computeSla } from '../services/slaCompliance.service';
import { computeEmpreinteCarbone, co2GasoilKg, co2ReseauKg } from '../services/carbon.service';
import { carboneFactors } from '../services/settings.service';
import { sendEmail } from '../services/email.service';
import { AppError } from '../utils/AppError';
import { sitePerimetre, isRestreint, estPrestataire } from '../utils/perimetre';
import { sourcesForConfig, libellePowerConfig, libelleStatutGE } from '../utils/energy';
import { etatsCarburant } from '../services/stockSite.service';
import { bucketsHoraires, compterParHeure, niveauAgitation } from '../utils/pouls';
import { anomaliesCarburantParSite } from '../services/anomaliesCarburantSite.service';
import { verdictPertes } from '../services/verdictPertes.service';

// ── Dashboard principal ──────────────────────────────────────
export async function getDashboard(req: Request, res: Response, next: NextFunction) {
  try {
    const { region } = req.query as Record<string, string>;

    // Périmètre prestataire : un utilisateur rattaché à un prestataire
    // (technicien OU superviseur) ne voit le pouls QUE des sites des lots
    // attribués à sa société — même règle que la liste des sites. Les internes
    // voient tout le parc.
    const me = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { prestataireId: true } });
    const perimetre = me?.prestataireId
      ? { lot: { assignments: { some: { prestataireId: me.prestataireId } } } }
      : {};
    const siteScope: Record<string, unknown> = { ...(region ? { region } : {}), ...perimetre };
    const siteWhere: Record<string, unknown> = { isActive: true, ...siteScope };

    const [sites, incidentsOuverts, incidentsCritiques, coupes, critiquesOuverts] = await Promise.all([
      prisma.site.findMany({ where: siteWhere }),
      prisma.incident.count({ where: { statut: { in: ['OUVERT', 'EN_COURS'] }, site: siteScope } }),
      prisma.incident.count({ where: { statut: { in: ['OUVERT', 'EN_COURS'] }, severite: 'CRITIQUE', site: siteScope } }),
      // Sites DISTINCTS coupés : la somme des lignes par prestataire compterait
      // deux fois un site dont le lot a deux titulaires. Un compte prestataire
      // ne voit pas les détections AUTO non prises en charge, comme sur la liste.
      prisma.coupureReseau.findMany({
        where: {
          dateFin: null, technologie: 'SITE', site: siteWhere,
          ...(me?.prestataireId ? { OR: [{ source: { not: 'OSS' as const } }, { priseEnChargePar: { not: null } }] } : {}),
        },
        select: { siteId: true },
        distinct: ['siteId'],
      }),
      prisma.incident.findMany({
        where: { statut: { in: ['OUVERT', 'EN_COURS'] }, severite: 'CRITIQUE', site: siteScope },
        orderBy: { dateOuverture: 'desc' },
        take: 5,
        select: { id: true, type: true, dateOuverture: true, site: { select: { nom: true } } },
      }),
    ]);

    // Stock & autonomie par site : même état que « Stock carburant » et que
    // l'alerte de 8 h (un site jamais mesuré n'est pas compté comme vide).
    const etats = await etatsCarburant(sites);
    const stocks = sites.map((site) => ({ site, stock: etats.get(site.id)! }));

    // Total sur le dernier stock CONNU : c'est celui du bilan conso & stock.
    const stockTotalLitres = stocks.reduce((s, x) => s + (x.stock.stockConnu ?? 0), 0);
    const nbNiveau = (niveau: string) => stocks.filter((x) => x.stock.niveauAlerte === niveau).length;
    const sitesVides = nbNiveau('VIDE');
    const sitesFaibles = nbNiveau('FAIBLE');
    const sitesOk = nbNiveau('OK');
    // Vides ET critiques : le mobile lit ce total sous ce nom.
    const sitesCritiques = sitesVides + nbNiveau('CRITIQUE');
    // Les vides ont déjà leur compteur : ici, ceux qu'on peut encore livrer à temps.
    const prochainesRuptures = stocks
      .filter((x) => ['CRITIQUE', 'FAIBLE', 'OK'].includes(x.stock.niveauAlerte) && x.stock.autonomieJours != null)
      .sort((a, b) => a.stock.autonomieJours! - b.stock.autonomieJours!)
      .slice(0, 5)
      .map((x) => ({
        siteId: x.site.id, nom: x.site.nom, region: x.site.region,
        stockLitres: Math.round(x.stock.stockLitres), autonomieJours: x.stock.autonomieJours, niveau: x.stock.niveauAlerte,
      }));
    const autonomies = stocks.map((x) => x.stock.autonomieJours).filter((a): a is number => a != null).sort((a, b) => a - b);
    const autonomieMediane = autonomies.length ? autonomies[Math.floor(autonomies.length / 2)] : null;

    // Répartition power config
    const parPowerConfig: Record<string, number> = {};
    sites.forEach((s) => { parPowerConfig[s.powerConfig] = (parPowerConfig[s.powerConfig] || 0) + 1; });

    // Stock par région
    const parRegion: Record<string, number> = {};
    stocks.forEach((x) => { parRegion[x.site.region] = (parRegion[x.site.region] || 0) + (x.stock.stockConnu ?? 0); });
    const stockParRegion = Object.entries(parRegion).map(([reg, stock]) => ({ region: reg, stock })).sort((a, b) => b.stock - a.stock);

    // Conso mensuelle 6 mois (GE vs CEET)
    const sixMoisAgo = startOfMonth(subMonths(new Date(), 5));
    const releves = await prisma.releveEnergie.findMany({
      where: { dateReleve: { gte: sixMoisAgo }, site: siteScope },
      select: { dateReleve: true, source: true, consommationKwh: true },
    });
    const consoMap = new Map<string, { ge: number; ceet: number }>();
    for (let i = 5; i >= 0; i--) {
      const key = moisCourt(subMonths(new Date(), i));
      consoMap.set(key, { ge: 0, ceet: 0 });
    }
    releves.forEach((r) => {
      const key = moisCourt(r.dateReleve);
      const bucket = consoMap.get(key);
      if (bucket && r.consommationKwh != null) {
        if (r.source === 'GE') bucket.ge += Number(r.consommationKwh);
        else if (r.source === 'CEET') bucket.ceet += Number(r.consommationKwh);
      }
    });
    const consoMensuelle = Array.from(consoMap.entries()).map(([mois, v]) => ({ mois, ge: Math.round(v.ge), ceet: Math.round(v.ceet) }));

    // Incidents récents
    const incidentsRecents = await prisma.incident.findMany({
      where: { site: siteScope },
      // Actifs d'abord (statut asc = ordre de l'enum OUVERT < EN_COURS < RESOLU
      // < CLOS), puis les plus récents : un incident résolu ne coiffe plus un
      // incident encore ouvert dans le widget du tableau de bord.
      orderBy: [{ statut: 'asc' }, { dateOuverture: 'desc' }],
      take: 8,
      include: { site: { select: { code: true, nom: true } } },
    });

    res.json({
      success: true,
      data: {
        sitesActifs: sites.length,
        incidentsOuverts,
        incidentsCritiques,
        sitesCritiques,
        sitesVides,
        sitesFaibles,
        sitesOk,
        sitesSansNiveau: sites.length - sitesCritiques - sitesFaibles - sitesOk,
        sitesCoupes: coupes.length,
        prochainesRuptures,
        incidentsCritiquesOuverts: critiquesOuverts.map((i) => ({
          id: i.id, siteNom: i.site?.nom ?? '', type: i.type, dateOuverture: i.dateOuverture,
        })),
        stockTotalLitres,
        autonomieMediane,
        parPowerConfig,
        stockParRegion,
        consoMensuelle,
        incidentsRecents: incidentsRecents.map((i) => ({
          id: i.id, siteCode: i.site?.code, siteNom: i.site?.nom, type: i.type, severite: i.severite, statut: i.statut,
        })),
      },
    });
  } catch (err) { next(err); }
}

// ── Ligne de vie : le pouls des dernières 24 h ───────────────
/**
 * Alimente la « ligne de vie » (en-tête mobile, tableau de bord NOC) avec de
 * la VRAIE donnée : incidents ouverts et coupures LOCALE démarrées, par heure,
 * sur les 24 dernières heures — plus un niveau d'agitation qui pilote la
 * couleur du tracé. Même périmètre prestataire que le dashboard.
 */
export async function getPouls24h(req: Request, res: Response, next: NextFunction) {
  try {
    const me = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { prestataireId: true } });
    const siteScope = me?.prestataireId
      ? { lot: { assignments: { some: { prestataireId: me.prestataireId } } } }
      : {};

    const now = new Date();
    const buckets = bucketsHoraires(now);
    const depuis = buckets[0];

    const [incidents, coupures, coupuresSiteEntierEnCours, coupuresEnCours, incidentsCritiquesEnCours, incidentsEnCours] = await Promise.all([
      prisma.incident.findMany({
        where: { dateOuverture: { gte: depuis }, site: siteScope },
        select: { dateOuverture: true },
      }),
      prisma.coupureReseau.findMany({
        where: { dateDebut: { gte: depuis }, origine: 'LOCALE', site: siteScope },
        select: { dateDebut: true },
      }),
      prisma.coupureReseau.count({ where: { dateFin: null, origine: 'LOCALE', technologie: 'SITE', site: siteScope } }),
      prisma.coupureReseau.count({ where: { dateFin: null, origine: 'LOCALE', site: siteScope } }),
      prisma.incident.count({ where: { statut: { in: ['OUVERT', 'EN_COURS'] }, severite: 'CRITIQUE', site: siteScope } }),
      prisma.incident.count({ where: { statut: { in: ['OUVERT', 'EN_COURS'] }, site: siteScope } }),
    ]);

    const parHeureIncidents = compterParHeure(incidents.map((i) => i.dateOuverture), buckets);
    const parHeureCoupures = compterParHeure(coupures.map((c) => c.dateDebut), buckets);

    res.json({
      success: true,
      data: {
        points: buckets.map((h, i) => ({
          heure: h.toISOString(),
          incidents: parHeureIncidents[i],
          coupures: parHeureCoupures[i],
        })),
        agitation: niveauAgitation({ coupuresSiteEntierEnCours, incidentsCritiquesEnCours, coupuresEnCours, incidentsEnCours }),
      },
    });
  } catch (err) { next(err); }
}

// ── Stock carburant détaillé ─────────────────────────────────
/**
 * Parc par prestataire (bloc du tableau de bord interne) : nombre de sites
 * de ses lots + combien sont ACTUELLEMENT en coupure site entier. Un site
 * dont le lot a deux titulaires (actif + passif) compte chez les deux -
 * chacun le couvre. `sitesNonAffectes` repère les trous d'affectation.
 * Réservé aux internes (comparatif inter-prestataires).
 */
export async function getParcPrestataires(_req: Request, res: Response, next: NextFunction) {
  try {
    const [lots, sitesNonAffectes, coupes] = await Promise.all([
      prisma.lot.findMany({
        select: {
          id: true,
          sites: { where: { isActive: true }, select: { id: true } },
          assignments: { select: { prestataireId: true, prestataire: { select: { nom: true } } } },
        },
      }),
      prisma.site.count({ where: { isActive: true, lotId: null } }),
      prisma.coupureReseau.findMany({
        where: { dateFin: null, technologie: 'SITE' },
        select: { siteId: true },
        distinct: ['siteId'],
      }),
    ]);
    const sitesCoupes = new Set(coupes.map((c) => c.siteId));
    const parPresta = new Map<string, { nom: string; nbSites: number; sitesCoupes: number }>();
    for (const lot of lots) {
      const uniques = new Map(lot.assignments.map((a) => [a.prestataireId, a.prestataire.nom]));
      const coupesLot = lot.sites.filter((s) => sitesCoupes.has(s.id)).length;
      for (const [pid, nom] of uniques) {
        const e = parPresta.get(pid) ?? { nom, nbSites: 0, sitesCoupes: 0 };
        e.nbSites += lot.sites.length;
        e.sitesCoupes += coupesLot;
        parPresta.set(pid, e);
      }
    }
    res.json({
      success: true,
      data: {
        prestataires: [...parPresta.values()].sort((a, b) => b.nbSites - a.nbSites),
        sitesNonAffectes,
      },
    });
  } catch (err) { next(err); }
}

export async function getStockCarburant(req: Request, res: Response, next: NextFunction) {
  try {
    const { region } = req.query as Record<string, string>;
    const perimetre = await sitePerimetre(req.user!.id);
    // Les COÛTS (FCFA) sont une lecture de pilotage interne : masqués côté
    // serveur pour tout compte prestataire — les litres suffisent à exploiter.
    const masquerCouts = await estPrestataire(req.user!.id);
    // SITES CONCERNÉS PAR LE CARBURANT : ceux qui ont un groupe électrogène OU
    // une cuve. Un site qui n'a ni l'un ni l'autre n'a pas un stock inconnu, il
    // n'a pas de stock du tout - l'afficher « 0 L · Cuve vide » gonflait le
    // compteur d'alertes et faisait passer une couverture réelle de 97 % pour
    // 66 %. Le couple décide : une cuve sans groupe reste du gasoil stocké, et
    // ne doit donc pas disparaître.
    // Définition partagée avec le bilan (utils/perimetreCarburant) : le complément
    // y est écrit explicitement, `NOT (cuve > 0)` valant NULL quand la cuve l'est.
    const concerne = SITES_AVEC_CARBURANT;
    const horsPerimetre = SITES_SANS_CARBURANT;
    const base = { isActive: true, ...(region ? { region } : {}), ...perimetre };
    const [sites, nbHorsPerimetre] = await Promise.all([
      prisma.site.findMany({ where: { ...base, ...concerne }, orderBy: { code: 'asc' } }),
      prisma.site.count({ where: { ...base, ...horsPerimetre } }),
    ]);
    const etats = await etatsCarburant(sites);
    // Au-delà de ce délai, la mesure ne dit plus l'état d'aujourd'hui : le
    // chiffre reste juste (c'est la dernière mesure connue), mais l'écran ne
    // doit pas laisser croire qu'il est frais.
    const seuilJours = getNum('carburant.fraicheurStockJours', 30);
    // Le stock affiché découle de la dernière jauge : si cette jauge est
    // justement celle qu'un contrôle a signalée, le lecteur doit le voir avant
    // d'envoyer un camion - ou de n'en envoyer aucun.
    const anomalies = await anomaliesCarburantParSite({ siteIds: sites.map((x) => x.id) });

    const data = sites.map((site) => {
      // Autonomie et niveau sur le stock ESTIMÉ, comme « Réapprovisionnement » ;
      // un site sans aucune mesure reste « non mesuré », jamais à 0.
      const stock = etats.get(site.id)!;
      const { dateStock } = stock;
      const ageJours = dateStock ? Math.floor((Date.now() - dateStock.getTime()) / 86_400_000) : null;
      return {
        siteId: site.id, code: site.code, nom: site.nom, region: site.region, statutGE: site.statutGE,
        ...stock,
        ageJours,
        perimee: ageJours != null && ageJours > seuilJours,
        saisiesSignalees: anomalies.get(site.id) ?? null,
        ...(masquerCouts ? { coutMoisFCFA: null } : {}),
      };
    });

    const resume = {
      // Sites MESURÉS seulement : additionner des zéros « inconnus » à des
      // niveaux réels donnait un total de parc qui ne pouvait pas correspondre
      // à celui du bilan conso & stock, lequel écarte les sites non mesurés.
      totalLitres: data.reduce((s, x) => s + (x.stockConnu ?? 0), 0),
      nbSitesMesures: data.filter((x) => x.mesure).length,
      nbSites: data.length,
      totalLitresMois: data.reduce((s, x) => s + x.litresMois, 0),
      totalCoutMoisFCFA: masquerCouts ? null : data.reduce((s, x) => s + (x.coutMoisFCFA ?? 0), 0),
      nbSitesVides: data.filter((x) => x.niveauAlerte === 'VIDE').length,
      nbSitesCritiques: data.filter((x) => x.niveauAlerte === 'CRITIQUE').length,
      nbSitesFaibles: data.filter((x) => x.niveauAlerte === 'FAIBLE').length,
      nbSitesSaisiesSignalees: data.filter((x) => x.saisiesSignalees).length,
      nbSitesPerimes: data.filter((x) => x.perimee).length,
      seuilFraicheurJours: seuilJours,
      // Annoncé plutôt que passé sous silence : une liste qui rétrécit sans
      // explication se lit comme une perte de données.
      nbSitesHorsPerimetre: nbHorsPerimetre,
    };

    res.json({ success: true, data: { resume, sites: data } });
  } catch (err) { next(err); }
}

// ── Consommation énergie ─────────────────────────────────────
export async function getConsoEnergie(req: Request, res: Response, next: NextFunction) {
  try {
    const { site_id, periode = '180' } = req.query as Record<string, string>;
    const since = new Date(Date.now() - parseInt(periode) * 24 * 60 * 60 * 1000);

    const releves = await prisma.releveEnergie.findMany({
      where: {
        dateReleve: { gte: since },
        ...(site_id ? { siteId: site_id } : {}),
        ...await (async () => { const pr = await sitePerimetre(req.user!.id); return isRestreint(pr) ? { site: pr } : {}; })(),
      },
      orderBy: { dateReleve: 'asc' },
      include: { site: { select: { code: true, nom: true } } },
    });

    const totalKwh = releves.reduce((s, r) => s + Number(r.consommationKwh ?? 0), 0);
    // Gasoil CONSOMMÉ (et non le niveau de cuve volumeGasoilLitres).
    const totalGasoil = releves.reduce((s, r) => s + Number(r.gasoilConsommeLitres ?? 0), 0);
    const totalHeuresGE = releves.reduce((s, r) => s + Number(r.heuresFonctGE ?? 0), 0);
    const coutTotal = releves.reduce((s, r) => s + Number(r.coutEstime ?? 0), 0);

    res.json({
      success: true,
      data: {
        periodeJours: parseInt(periode),
        totaux: { consoKwh: Math.round(totalKwh), gasoilLitres: Math.round(totalGasoil), heuresGE: Math.round(totalHeuresGE), coutFCFA: coutTotal },
        nbReleves: releves.length,
        releves: releves.map((r) => ({
          date: r.dateReleve, site: r.site?.nom ?? r.site?.code, source: r.source,
          consommationKwh: r.consommationKwh != null ? Number(r.consommationKwh) : null,
          gasoilConsommeLitres: r.gasoilConsommeLitres != null ? Number(r.gasoilConsommeLitres) : null,
          heuresFonctGE: r.heuresFonctGE != null ? Number(r.heuresFonctGE) : null,
        })),
      },
    });
  } catch (err) { next(err); }
}

// ── Rapport maintenance ──────────────────────────────────────
export async function getRapportMaintenance(req: Request, res: Response, next: NextFunction) {
  try {
    const { periode = '30', region } = req.query as Record<string, string>;
    const since = new Date(Date.now() - parseInt(periode) * 24 * 60 * 60 * 1000);
    const pMnt = await sitePerimetre(req.user!.id);
    const where = { datePlanifiee: { gte: since }, ...((region || isRestreint(pMnt)) ? { site: { ...(region ? { region } : {}), ...pMnt } } : {}) };

    const maintenances = await prisma.maintenance.findMany({ where, select: { type: true, statut: true, categorie: true, dureeMinutes: true } });

    const parStatut: Record<string, number> = {};
    const parCategorie: Record<string, number> = {};
    maintenances.forEach((m) => {
      parStatut[m.statut] = (parStatut[m.statut] || 0) + 1;
      parCategorie[m.categorie] = (parCategorie[m.categorie] || 0) + 1;
    });
    const terminees = maintenances.filter((m) => m.statut === 'TERMINEE');
    const dureeMoyenne = terminees.length
      ? Math.round(terminees.reduce((s, m) => s + (m.dureeMinutes || 0), 0) / terminees.length) : 0;

    res.json({
      success: true,
      data: {
        total: maintenances.length,
        preventives: maintenances.filter((m) => m.type === 'PREVENTIVE').length,
        curatives: maintenances.filter((m) => m.type === 'CURATIVE').length,
        terminees: terminees.length,
        dureeMoyenneMinutes: dureeMoyenne,
        parStatut, parCategorie,
      },
    });
  } catch (err) { next(err); }
}

// ── Rapport incidents (réutilise la logique KPI) ─────────────
export async function getRapportIncidents(req: Request, res: Response, next: NextFunction) {
  try {
    const { periode = '30', region } = req.query as Record<string, string>;
    const since = new Date(Date.now() - parseInt(periode) * 24 * 60 * 60 * 1000);
    const incidents = await prisma.incident.findMany({
      where: {
        dateOuverture: { gte: since },
        ...await (async () => { const pr = await sitePerimetre(req.user!.id); return (region || isRestreint(pr)) ? { site: { ...(region ? { region } : {}), ...pr } } : {}; })(),
      },
      select: { type: true, severite: true, statut: true, dureeCoupureMinutes: true, delaiInterventionMinutes: true },
    });

    const resolus = incidents.filter((i) => ['RESOLU', 'CLOS'].includes(i.statut));
    const mttr = resolus.length ? Math.round(resolus.reduce((s, i) => s + (i.dureeCoupureMinutes || 0), 0) / resolus.length) : 0;
    const mtti = resolus.length ? Math.round(resolus.reduce((s, i) => s + (i.delaiInterventionMinutes || 0), 0) / resolus.length) : 0;

    res.json({ success: true, data: { total: incidents.length, resolus: resolus.length, mttrMinutes: mttr, mttiMinutes: mtti } });
  } catch (err) { next(err); }
}

// ── Génération du rapport mensuel (données agrégées) ─────────
export async function buildMonthlyData(annee: number, mois: number, region?: string): Promise<MonthlyReportData> {
  const debut = startOfMonth(new Date(annee, mois - 1, 1));
  const fin = endOfMonth(debut);
  const siteRegion = region ? { site: { region } } : {};

  const [sitesActifs, incidents, maintenances, depotages, releves, manquants] = await Promise.all([
    prisma.site.count({ where: { isActive: true, ...(region ? { region } : {}) } }),
    prisma.incident.findMany({ where: { dateOuverture: { gte: debut, lte: fin }, ...siteRegion }, select: { statut: true, dureeCoupureMinutes: true, delaiInterventionMinutes: true } }),
    prisma.maintenance.findMany({ where: { datePlanifiee: { gte: debut, lte: fin }, ...siteRegion }, select: { type: true } }),
    prisma.depotage.findMany({ where: { dateDepotage: { gte: debut, lte: fin }, ...siteRegion }, select: { volumeLitres: true, coutTotal: true } }),
    prisma.releveEnergie.findMany({ where: { dateReleve: { gte: debut, lte: fin }, ...siteRegion }, select: { consommationKwh: true, coutEstime: true } }),
    computeManquants({ annee, mois, region }),
  ]);

  const resolus = incidents.filter((i) => ['RESOLU', 'CLOS'].includes(i.statut));

  return {
    annee, mois, region,
    sitesActifs,
    incidents: {
      total: incidents.length,
      resolus: resolus.length,
      mttrMinutes: resolus.length ? Math.round(resolus.reduce((s, i) => s + (i.dureeCoupureMinutes || 0), 0) / resolus.length) : 0,
      mttiMinutes: resolus.length ? Math.round(resolus.reduce((s, i) => s + (i.delaiInterventionMinutes || 0), 0) / resolus.length) : 0,
    },
    maintenances: {
      total: maintenances.length,
      preventives: maintenances.filter((m) => m.type === 'PREVENTIVE').length,
      curatives: maintenances.filter((m) => m.type === 'CURATIVE').length,
    },
    carburant: {
      nbDepotages: depotages.length,
      volumeDepoteLitres: Math.round(depotages.reduce((s, d) => s + Number(d.volumeLitres), 0)),
      coutTotalFCFA: depotages.reduce((s, d) => s + Number(d.coutTotal ?? 0), 0),
    },
    energie: {
      consoTotaleKwh: Math.round(releves.reduce((s, r) => s + Number(r.consommationKwh ?? 0), 0)),
      coutEstimeFCFA: releves.reduce((s, r) => s + Number(r.coutEstime ?? 0), 0),
    },
    manquants: {
      totalLitres: manquants.totaux.manquantSitesLitres,
      nbSites: manquants.totaux.nbSitesManquants,
      // Compteur camion seulement en national (non régionalisable).
      nbCamionsEcart: region ? undefined : manquants.totaux.nbCamionsEcart,
      topSites: manquants.parSite.slice(0, 5).map((s) => ({ code: s.siteCode, nom: s.siteNom, manquant: s.manquant })),
    },
  };
}

export async function getRapportMensuelPdf(req: Request, res: Response, next: NextFunction) {
  try {
    const annee = parseInt(req.params.annee);
    const mois = parseInt(req.params.mois);
    if (!annee || mois < 1 || mois > 12) throw new AppError('Année/mois invalides', 400);

    const data = await buildMonthlyData(annee, mois, req.query.region as string | undefined);
    const pdf = await generateMonthlyReportPdf(data);

    await auditLog(req.user!.id, 'EXPORT', 'rapport_mensuel', undefined, { annee, mois }, req);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="rapport-${annee}-${String(mois).padStart(2, '0')}.pdf"`);
    res.send(pdf);
  } catch (err) { next(err); }
}

export async function sendRapportMensuel(req: Request, res: Response, next: NextFunction) {
  try {
    const { destinataires, annee, mois, region } = req.body as {
      destinataires: string[]; annee: number; mois: number; region?: string;
    };
    if (!destinataires?.length) throw new AppError('Liste de destinataires requise', 400);

    const now = new Date();
    const an = annee || now.getFullYear();
    const mo = mois || now.getMonth() + 1;
    const data = await buildMonthlyData(an, mo, region);
    const pdf = await generateMonthlyReportPdf(data);

    const sent = await sendEmail({
      to: destinataires,
      subject: `Rapport mensuel E&M OpS - ${String(mo).padStart(2, '0')}/${an}`,
      html: `<p>Bonjour,</p><p>Veuillez trouver ci-joint le rapport mensuel d'exploitation (${String(mo).padStart(2, '0')}/${an}).</p>`,
      attachments: [{ filename: `rapport-${an}-${String(mo).padStart(2, '0')}.pdf`, content: pdf, contentType: 'application/pdf' }],
    });

    await auditLog(req.user!.id, 'EXPORT', 'rapport_mensuel', undefined, { annee: an, mois: mo, destinataires, sent }, req);
    res.json({ success: true, message: sent ? 'Rapport envoyé' : 'SMTP non configuré - rapport non envoyé', data: { sent } });
  } catch (err) { next(err); }
}

// ── Conformité des maintenances passives ─────────────────────
// Maintenances passives clôturées AVEC vs SANS relevés énergie, par prestataire.
const PASSIVE_CATS = ['GE', 'BATTERIE', 'CLIMATISEUR', 'CABLE'];

/**
 * Charge et agrège la conformité des maintenances passives : la liste part des
 * PRESTATAIRES TITULAIRES DE LOTS (scope passif), pas des maintenances — un
 * prestataire qui n'a RIEN clôturé sur la période (le cas le plus grave)
 * apparaît avec 0, au lieu de disparaître du rapport. tauxConformite est null
 * quand rien n'est clôturé (conformité indéfinie, pas 0 %).
 *
 * Période CALENDAIRE : un MOIS précis (annee + mois, défaut : mois courant) —
 * c'est le pas des obligations contractuelles. L'évolution couvre les
 * EVOLUTION_MOIS mois qui se terminent au mois choisi.
 */
const EVOLUTION_MOIS = 6;
async function chargerConformiteMaintenance(req: Request) {
  const { annee, mois, prestataire_id, region } = req.query as Record<string, string>;
  const maintenant = new Date();
  const a = parseInt(annee) || maintenant.getUTCFullYear();
  // `mois` explicite mais invalide (0, texte) → refus franc plutôt qu'un
  // repli silencieux sur le mois courant (incohérent avec le refus de 13).
  const mo = mois != null && mois !== '' ? parseInt(mois) : maintenant.getUTCMonth() + 1;
  if (!Number.isFinite(mo) || mo < 1 || mo > 12) throw new AppError('Mois invalide.', 400);
  const debutMois = new Date(Date.UTC(a, mo - 1, 1));
  const finMois = new Date(Date.UTC(a, mo, 1));
  // Fenêtre élargie pour la série d'évolution (le mois choisi inclus).
  const since = new Date(Date.UTC(a, mo - EVOLUTION_MOIS, 1));
  const pr = await sitePerimetre(req.user!.id);
  const restreint = isRestreint(pr);

  const maints = await prisma.maintenance.findMany({
    where: {
      statut: 'TERMINEE',
      categorie: { in: PASSIVE_CATS as never[] },
      dateFin: { gte: since, lt: finMois },
      ...(prestataire_id ? { prestataireId: prestataire_id } : {}),
      ...((region || restreint) ? { site: { ...(region ? { region } : {}), ...pr } } : {}),
    },
    // Sélection minimale (agrégats seulement) et AUCUN plafond : la fenêtre de
    // 6 mois borne le volume, et un take tronquerait silencieusement les mois
    // anciens de la série d'évolution sur un gros parc.
    select: {
      dateFin: true, prestataireId: true, siteId: true, invalideeLe: true,
      prestataire: { select: { nom: true } },
      _count: { select: { releves: true } },
    },
  });

  // Les EVOLUTION_MOIS mois calendaires qui se terminent au mois choisi.
  const MOIS_COURT = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
  const moisListe: { mois: string; label: string }[] = [];
  for (let i = EVOLUTION_MOIS - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(a, mo - 1 - i, 1));
    const ma = d.getUTCFullYear();
    const mm = d.getUTCMonth();
    moisListe.push({ mois: `${ma}-${String(mm + 1).padStart(2, '0')}`, label: `${MOIS_COURT[mm]}${ma !== a ? ` ${ma}` : ''}` });
  }
  const cleMois = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  const cleMoisChoisi = `${a}-${String(mo).padStart(2, '0')}`;
  // Le mois choisi porte les chiffres du rapport ; le reste nourrit l'évolution.
  const duMois = maints.filter((m) => m.dateFin && cleMois(m.dateFin) === cleMoisChoisi);

  const map = new Map<string, { prestataireId: string; prestataireNom: string; total: number; conformes: number }>();
  // Amorçage : tous les prestataires actifs tenant un lot passif dont
  // l'attribution recouvre la période. Un utilisateur restreint (superviseur
  // prestataire) n'amorce que le sien - pas de fuite du reste du parc.
  const monPrestataireId = restreint
    ? (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { prestataireId: true } }))?.prestataireId
    : null;
  const assignes = await prisma.lotAssignment.findMany({
    where: {
      scope: { in: ['PASSIVE', 'LES_DEUX'] },
      // Attribution couvrant le MOIS CHOISI (pas la fenêtre d'évolution).
      OR: [{ dateFin: null }, { dateFin: { gte: debutMois } }],
      AND: [{ OR: [{ dateDebut: null }, { dateDebut: { lt: finMois } }] }],
      ...(prestataire_id ? { prestataireId: prestataire_id } : {}),
      ...(restreint ? { prestataireId: monPrestataireId ?? '∅' } : {}),
      ...(region ? { lot: { region } } : {}),
      prestataire: { isActive: true },
    },
    select: {
      prestataireId: true, lotId: true, scope: true, dateFin: true,
      prestataire: { select: { nom: true } },
      lot: { select: { _count: { select: { sites: { where: { isActive: true } } } } } },
    },
    orderBy: { scope: 'asc' }, // PASSIVE avant LES_DEUX
  });
  // Titulaire du lot pour le mois : en cas de PASSATION en cours de mois (deux
  // attributions recouvrant le mois), c'est celui qui tient le lot en FIN de
  // mois qui porte le dû - déterministe, et le parc n'est compté qu'une fois.
  const passifByLot = new Map<string, string>();
  const finAssign = new Map<string, number>();
  for (const a of assignes) {
    const fin = (a as { dateFin?: Date | null }).dateFin?.getTime() ?? Number.POSITIVE_INFINITY;
    if (!passifByLot.has(a.lotId) || fin > (finAssign.get(a.lotId) ?? -1)) {
      passifByLot.set(a.lotId, a.prestataireId);
      finAssign.set(a.lotId, fin);
    }
  }
  // Parc de chaque prestataire = sites actifs de ses lots passifs (un lot
  // n'est compté qu'une fois même en double scope).
  const lotsVus = new Map<string, Set<string>>();
  const parcParPrestataire = new Map<string, number>();
  for (const a of assignes) {
    if (!map.has(a.prestataireId)) {
      map.set(a.prestataireId, { prestataireId: a.prestataireId, prestataireNom: a.prestataire.nom, total: 0, conformes: 0 });
    }
    // Parc : le lot n'est compté que chez son TITULAIRE du mois (sinon une
    // passation en cours de mois comptait les mêmes sites chez les deux).
    const vus = lotsVus.get(a.prestataireId) ?? new Set<string>();
    if (!vus.has(a.lotId) && passifByLot.get(a.lotId) === a.prestataireId) {
      vus.add(a.lotId);
      lotsVus.set(a.prestataireId, vus);
      parcParPrestataire.set(a.prestataireId, (parcParPrestataire.get(a.prestataireId) ?? 0) + a.lot._count.sites);
    }
  }
  // ── DÛ CONTRACTUEL : moteur PARTAGÉ (conformiteTaches.service) - mêmes
  //    règles que le récap journalier : dueness par fréquence, première
  //    planification manuelle des trim./sem., date de référence des
  //    mensuelles, suivi « dépotage » validé par les données. ──
  const sitesContrat = await prisma.site.findMany({
    where: {
      isActive: true, lotId: { in: [...passifByLot.keys()] },
      ...(region ? { region } : {}),
      ...(restreint ? pr : {}),
    },
    select: {
      id: true, nom: true, region: true, lotId: true,
      typePylone: true, hasClimatiseur: true, hasExtincteurs: true,
      powerConfig: true, statutGE: true, cuveVolumeLitres: true,
    },
  });
  const duParSite = await calculerDuParSite(sitesContrat, moisListe.map((m) => m.mois), cleMoisChoisi);
  const tachesCatalogue = tachesCataloguePassif();

  const duesPar = new Map<string, number>();
  const realiseesPar = new Map<string, number>();
  // Dues non réalisées mais JUSTIFIÉES (site inaccessible) : dans le dû et le
  // taux, hors retard - comptées à part.
  const justifieesPar = new Map<string, number>();
  const sitesAvecDuPar = new Map<string, Set<string>>();
  const sitesEnRetardPar = new Map<string, Set<string>>();
  const sitesConformesPar = new Map<string, Set<string>>();
  const evolutionDuPar = new Map<string, Map<string, { dues: number; realisees: number }>>();
  const matriceSites: { siteId: string; site: string; region: string; prestataireId: string; powerConfig: string; statutGE: string; statuts: Record<string, StatutTacheMois>; conforme: boolean }[] = [];
  for (const site of sitesContrat) {
    const pid = passifByLot.get(site.lotId!)!;
    const du = duParSite.get(site.id)!;
    const evo = evolutionDuPar.get(pid) ?? evolutionDuPar.set(pid, new Map()).get(pid)!;
    for (const [mois, c] of du.parMois) {
      if (!c.dues) continue;
      const eb = evo.get(mois) ?? { dues: 0, realisees: 0 };
      eb.dues += c.dues;
      eb.realisees += c.realisees;
      evo.set(mois, eb);
    }
    const cible = du.parMois.get(cleMoisChoisi) ?? { dues: 0, realisees: 0, justifiees: 0 };
    if (cible.dues > 0) {
      duesPar.set(pid, (duesPar.get(pid) ?? 0) + cible.dues);
      realiseesPar.set(pid, (realiseesPar.get(pid) ?? 0) + cible.realisees);
      justifieesPar.set(pid, (justifieesPar.get(pid) ?? 0) + cible.justifiees);
      (sitesAvecDuPar.get(pid) ?? sitesAvecDuPar.set(pid, new Set()).get(pid)!).add(site.id);
      if (!du.conforme) (sitesEnRetardPar.get(pid) ?? sitesEnRetardPar.set(pid, new Set()).get(pid)!).add(site.id);
    }
    matriceSites.push({
      siteId: site.id, site: site.nom, region: site.region, prestataireId: pid,
      // La configuration d'énergie EXPLIQUE la matrice : c'est elle (avec le
      // statut du GE) qui rend une tâche applicable ou N/A. Sans elle, le
      // lecteur du rapport ne peut pas vérifier qu'un « — » est légitime.
      powerConfig: site.powerConfig, statutGE: site.statutGE,
      statuts: du.statuts, conforme: du.conforme,
    });
  }
  matriceSites.sort((x, y) => x.site.localeCompare(y.site));
  // La règle contractuelle : un site est CONFORME pour son prestataire si
  // TOUTES ses maintenances dues du mois en cours sont réalisées (rapproché
  // par identifiant de site - jamais par nom, deux homonymes sont possibles).
  for (const [pid, sites] of sitesAvecDuPar) {
    const enRetard = sitesEnRetardPar.get(pid) ?? new Set<string>();
    sitesConformesPar.set(pid, new Set([...sites].filter((sid) => !enRetard.has(sid))));
  }

  const sitesCouvertsPar = new Map<string, Set<string>>();
  const invalideesPar = new Map<string, number>();
  const evolutionPar = new Map<string, Map<string, { total: number; conformes: number }>>();
  for (const m of maints) {
    const key = m.prestataireId ?? 'NON_ATTRIBUE';
    // Une maintenance INVALIDÉE par le manager est non conforme quel que soit
    // son contenu - une fiche contestée ne peut pas améliorer le taux.
    const conforme = m._count.releves > 0 && !m.invalideeLe;
    // Toute la fenêtre nourrit la série d'évolution…
    const evo = evolutionPar.get(key) ?? evolutionPar.set(key, new Map()).get(key)!;
    const mk = m.dateFin ? cleMois(m.dateFin) : cleMoisChoisi;
    const b = evo.get(mk) ?? { total: 0, conformes: 0 };
    b.total++;
    if (conforme) b.conformes++;
    evo.set(mk, b);
    // …mais seul le MOIS CHOISI porte les chiffres du tableau.
    if (mk !== cleMoisChoisi) continue;
    if (!map.has(key)) {
      map.set(key, { prestataireId: key, prestataireNom: m.prestataire?.nom ?? 'Non attribué', total: 0, conformes: 0 });
    }
    const e = map.get(key)!;
    e.total++;
    if (conforme) e.conformes++;
    if (m.invalideeLe) invalideesPar.set(key, (invalideesPar.get(key) ?? 0) + 1);
    (sitesCouvertsPar.get(key) ?? sitesCouvertsPar.set(key, new Set()).get(key)!).add(m.siteId);
  }

  const parPrestataire = Array.from(map.values())
    .map((e) => {
      const parcSites = parcParPrestataire.get(e.prestataireId) ?? null;
      const sitesCouverts = sitesCouvertsPar.get(e.prestataireId)?.size ?? 0;
      const evo = evolutionPar.get(e.prestataireId);
      const dues = duesPar.get(e.prestataireId) ?? 0;
      const realisees = realiseesPar.get(e.prestataireId) ?? 0;
      const sitesAvecDu = sitesAvecDuPar.get(e.prestataireId)?.size ?? 0;
      const evoDu = evolutionDuPar.get(e.prestataireId);
      return {
        ...e,
        nonConformes: e.total - e.conformes,
        invalidees: invalideesPar.get(e.prestataireId) ?? 0,
        tauxQualite: e.total ? Math.round((e.conformes / e.total) * 100) : null,
        // CONFORMITÉ CONTRACTUELLE : tâches dues du mois réalisées / dues.
        dues,
        realisees,
        justifiees: justifieesPar.get(e.prestataireId) ?? 0,
        tauxContractuel: dues ? Math.round((realisees / dues) * 100) : null,
        sitesAvecDu,
        sitesConformes: sitesConformesPar.get(e.prestataireId)?.size ?? 0,
        parcSites,
        sitesCouverts,
        couverturePct: parcSites ? Math.min(100, Math.round((sitesCouverts / parcSites) * 100)) : null,
        evolution: moisListe.map(({ mois, label }) => {
          const b = evoDu?.get(mois);
          return { mois, label, dues: b?.dues ?? 0, realisees: b?.realisees ?? 0, taux: b?.dues ? Math.round((b.realisees / b.dues) * 100) : null };
        }),
      };
    })
    .sort((a, b) => b.dues - a.dues || a.prestataireNom.localeCompare(b.prestataireNom));

  // Sites INACCESSIBLES pendant le mois choisi (au moins un jour) : la
  // justification des tâches non faites, avec le motif et les dates.
  const debutMoisChoisi = new Date(Date.UTC(a, mo - 1, 1));
  const finMoisChoisi = new Date(Date.UTC(a, mo, 1));
  const periodesMois = await prisma.inaccessibiliteSite.findMany({
    where: {
      siteId: { in: sitesContrat.map((x) => x.id) },
      debutLe: { lt: finMoisChoisi },
      OR: [{ finLe: null }, { finLe: { gte: debutMoisChoisi } }],
    },
    orderBy: { debutLe: 'asc' },
    select: { siteId: true, debutLe: true, finLe: true, motif: true },
  });
  const nomSite = new Map(sitesContrat.map((x) => [x.id, x.nom]));
  const sitesInaccessibles = periodesMois.map((p) => ({
    siteId: p.siteId,
    site: nomSite.get(p.siteId) ?? '',
    debut: p.debutLe,
    fin: p.finLe,
    motif: p.motif,
    tachesJustifiees: Object.values(duParSite.get(p.siteId)?.statuts ?? {}).filter((x) => x === 'JUSTIFIE').length,
  }));

  const MOIS_PLEIN = ['', 'janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
  return { annee: a, mois: mo, labelMois: `${MOIS_PLEIN[mo]} ${a}`, region, duMois, parPrestataire, moisListe, matriceSites, tachesCatalogue, sitesInaccessibles };
}

export async function getConformiteMaintenance(req: Request, res: Response, next: NextFunction) {
  try {
    const { annee, mois, labelMois, duMois, parPrestataire, moisListe, sitesInaccessibles } = await chargerConformiteMaintenance(req);

    const conformes = parPrestataire.reduce((s, x) => s + x.conformes, 0);
    const parcSites = parPrestataire.reduce((s, x) => s + (x.parcSites ?? 0), 0);
    const sitesCouverts = parPrestataire.reduce((s, x) => s + x.sitesCouverts, 0);
    const dues = parPrestataire.reduce((s, x) => s + x.dues, 0);
    const realisees = parPrestataire.reduce((s, x) => s + x.realisees, 0);
    const justifiees = parPrestataire.reduce((s, x) => s + x.justifiees, 0);
    const sitesAvecDu = parPrestataire.reduce((s, x) => s + x.sitesAvecDu, 0);
    const sitesConformes = parPrestataire.reduce((s, x) => s + x.sitesConformes, 0);
    res.json({
      success: true,
      data: {
        annee,
        moisChoisi: mois,
        labelMois,
        totaux: {
          // Conformité CONTRACTUELLE : le dû du mois (catalogue × sites).
          dues,
          realisees,
          // Manquantes = en RETARD : les justifiées (site inaccessible) n'en sont pas.
          justifiees,
          manquantes: dues - realisees - justifiees,
          tauxContractuel: dues ? Math.round((realisees / dues) * 100) : null,
          sitesAvecDu,
          sitesConformes,
          // Qualité des clôtures du mois (relevés joints, invalidations).
          total: duMois.length,
          conformes,
          nonConformes: duMois.length - conformes,
          tauxQualite: duMois.length ? Math.round((conformes / duMois.length) * 100) : null,
          parcSites,
          sitesCouverts,
          couverturePct: parcSites ? Math.min(100, Math.round((sitesCouverts / parcSites) * 100)) : null,
        },
        mois: moisListe,
        parPrestataire,
        sitesInaccessibles,
      },
    });
  } catch (err) { next(err); }
}

/**
 * Export du rapport de conformité : la synthèse par prestataire ET le détail
 * des maintenances non conformes (clôturées sans relevé énergie) — c'est la
 * liste actionnable, celle des fiches à relancer auprès des prestataires.
 */
export async function exportConformiteMaintenance(req: Request, res: Response, next: NextFunction) {
  try {
    // Export dessiné (mois seul) : plus de sélecteur de colonnes ici.
    if (req.query.colonnes === '?') return res.json({ success: true, data: [] });

    const { annee, mois, labelMois, region, parPrestataire, matriceSites, tachesCatalogue, sitesInaccessibles } = await chargerConformiteMaintenance(req);
    const nomsPrestataires = new Map(parPrestataire.map((p) => [p.prestataireId, p.prestataireNom]));
    const donnees = {
      labelMois,
      region: region || undefined,
      parPrestataire,
      taches: tachesCatalogue.map((t) => ({ numero: t.numero, key: t.key, libelle: t.libelle })),
      sites: matriceSites.map((s) => ({
        ...s,
        energie: libellePowerConfig(s.powerConfig),
        ge: libelleStatutGE(s.statutGE),
      })),
      nomsPrestataires,
      sitesInaccessibles,
    };
    await auditLog(req.user!.id, 'EXPORT', 'conformite_maintenance', undefined,
      { annee, mois, sites: matriceSites.length, prestataires: parPrestataire.length, format: req.params.format }, req);

    const base = `conformite-maintenances-${annee}-${String(mois).padStart(2, '0')}`;
    if (req.params.format === 'pdf') {
      const buffer = await buildConformitePdf(donnees);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.pdf"`);
      return res.send(buffer);
    }
    const buffer = await buildConformiteXlsx(donnees);
    setXlsxHeaders(res, `${base}.xlsx`);
    res.send(buffer);
  } catch (err) { next(err); }
}

/**
 * Sites suspects de perte/vol de carburant, triés par score. S'appuie sur les
 * écarts déjà réconciliés à chaque dépotage (surconsommation, manquant livraison).
 */
export async function getAnomaliesCarburant(req: Request, res: Response, next: NextFunction) {
  try {
    const jours = req.query.jours ? parseInt(String(req.query.jours), 10) : 90;
    // VERDICT UNIQUE : le bilan matière tranche quand il existe, les écarts aux
    // dépotages prennent le relais, et des saisies non vérifiées suspendent la
    // conclusion. Voir verdictPertes.service.ts pour la hiérarchie.
    const data = await verdictPertes({ jours });
    const totalPerteFCFA = data.reduce((s, x) => s + x.perteFCFA, 0);
    const totalPerteLitres = data.reduce((s, x) => s + x.litresNonExpliques, 0);
    res.json({
      success: true,
      data,
      meta: {
        jours,
        nbSites: data.length,
        critiques: data.filter((s) => s.niveau === 'CRITIQUE').length,
        suspects: data.filter((s) => s.niveau === 'SUSPECT').length,
        aFiabiliser: data.filter((s) => s.niveau === 'A_FIABILISER').length,
        parBilanMatiere: data.filter((s) => s.origine === 'BILAN_MATIERE').length,
        totalPerteLitres,
        totalPerteFCFA,
      },
    });
  } catch (err) { next(err); }
}

/**
 * Tableau de bord Direction : indicateurs consolidés et financiers sur une
 * fenêtre de N mois (coûts énergie, pertes carburant, tendance, top sites,
 * performance maintenance/incidents). S'appuie sur les données déjà agrégées.
 */
export async function getDashboardDirection(req: Request, res: Response, next: NextFunction) {
  try {
    const mois = req.query.mois ? Math.max(1, Math.min(24, parseInt(String(req.query.mois), 10))) : 6;
    const depuis = startOfMonth(subMonths(new Date(), mois - 1));

    const [releves, maints, incidents, anomalies, nbSitesActifs] = await Promise.all([
      prisma.releveEnergie.findMany({
        where: { dateReleve: { gte: depuis } },
        select: { dateReleve: true, source: true, coutEstime: true, gasoilConsommeLitres: true, consommationKwh: true,
          site: { select: { id: true, code: true, nom: true, region: true } } },
      }),
      prisma.maintenance.findMany({
        where: { datePlanifiee: { gte: depuis } },
        select: { type: true, statut: true },
      }),
      prisma.incident.findMany({
        where: { dateOuverture: { gte: depuis } },
        select: { statut: true, dureeCoupureMinutes: true, delaiInterventionMinutes: true, site: { select: { region: true } } },
      }),
      // MÊME VERDICT que l'écran « Pertes carburant » : le tableau de bord
      // Direction affichait sa propre somme, issue des seuls écarts aux
      // dépotages - deux montants de perte circulaient pour le même parc.
      verdictPertes({ jours: mois * 30 }),
      prisma.site.count({ where: { isActive: true } }),
    ]);

    // ── Coûts énergie (gasoil vs CEET) + série mensuelle ──
    const moisKeys: string[] = [];
    for (let i = mois - 1; i >= 0; i--) moisKeys.push(moisCourt(subMonths(new Date(), i)));
    const serie = new Map(moisKeys.map((k) => [k, { mois: k, coutGasoil: 0, coutCeet: 0, gasoilLitres: 0 }]));
    let coutGasoil = 0, coutCeet = 0, gasoilLitres = 0;
    // Empreinte carbone dérivée des mêmes relevés (scope 1 GE, scope 2 réseau, solaire évité).
    const cf = carboneFactors();
    let co2GeKg = 0, co2CeetKg = 0, solaireKwh = 0;
    const parRegion = new Map<string, { region: string; coutEnergie: number; gasoilLitres: number; incidents: number }>();
    const parSite = new Map<string, { code: string; nom: string; region: string; coutEnergie: number }>();

    for (const r of releves) {
      const cout = r.coutEstime != null ? Number(r.coutEstime) : 0;
      const litres = r.gasoilConsommeLitres != null ? Number(r.gasoilConsommeLitres) : 0;
      const kwh = r.consommationKwh != null ? Number(r.consommationKwh) : 0;
      const key = moisCourt(r.dateReleve);
      const bucket = serie.get(key);
      if (r.source === 'GE') { coutGasoil += cout; gasoilLitres += litres; co2GeKg += co2GasoilKg(litres, cf); if (bucket) { bucket.coutGasoil += cout; bucket.gasoilLitres += litres; } }
      else if (r.source === 'CEET') { coutCeet += cout; co2CeetKg += co2ReseauKg(kwh, cf); if (bucket) bucket.coutCeet += cout; }
      else if (r.source === 'SOLAIRE') { solaireKwh += kwh; }

      const reg = r.site?.region ?? '-';
      const pr = parRegion.get(reg) ?? { region: reg, coutEnergie: 0, gasoilLitres: 0, incidents: 0 };
      pr.coutEnergie += cout; pr.gasoilLitres += litres; parRegion.set(reg, pr);

      if (r.site) {
        const ps = parSite.get(r.site.id) ?? { code: r.site.code, nom: r.site.nom, region: r.site.region, coutEnergie: 0 };
        ps.coutEnergie += cout; parSite.set(r.site.id, ps);
      }
    }
    for (const i of incidents) {
      const reg = i.site?.region ?? '-';
      const pr = parRegion.get(reg) ?? { region: reg, coutEnergie: 0, gasoilLitres: 0, incidents: 0 };
      pr.incidents += 1; parRegion.set(reg, pr);
    }

    // ── Performance maintenance (respect du préventif) ──
    const prev = maints.filter((m) => m.type === 'PREVENTIVE');
    const prevRealisees = prev.filter((m) => m.statut === 'TERMINEE').length;
    const curatives = maints.filter((m) => m.type === 'CURATIVE').length;

    // ── Incidents : MTTR / MTTA ──
    const resolus = incidents.filter((i) => i.dureeCoupureMinutes != null);
    const mttr = resolus.length ? Math.round(resolus.reduce((s, i) => s + (i.dureeCoupureMinutes ?? 0), 0) / resolus.length) : null;
    const avecDelai = incidents.filter((i) => i.delaiInterventionMinutes != null);
    const mtta = avecDelai.length ? Math.round(avecDelai.reduce((s, i) => s + (i.delaiInterventionMinutes ?? 0), 0) / avecDelai.length) : null;

    const pertesFCFA = anomalies.reduce((s, a) => s + a.perteFCFA, 0);
    const pertesLitres = anomalies.reduce((s, a) => s + a.litresNonExpliques, 0);

    res.json({
      success: true,
      data: {
        periodeMois: mois,
        kpis: {
          coutEnergieFCFA: Math.round(coutGasoil + coutCeet),
          coutGasoilFCFA: Math.round(coutGasoil),
          coutCeetFCFA: Math.round(coutCeet),
          gasoilLitres: Math.round(gasoilLitres),
          pertesCarburantFCFA: pertesFCFA,
          pertesCarburantLitres: pertesLitres,
          partPertes: gasoilLitres > 0 ? Math.round((pertesLitres / gasoilLitres) * 100) : 0,
          nbSitesActifs,
          tauxPreventif: prev.length ? Math.round((prevRealisees / prev.length) * 100) : null,
          preventivesRealisees: prevRealisees,
          preventivesPlanifiees: prev.length,
          curatives,
          incidentsTotal: incidents.length,
          incidentsOuverts: incidents.filter((i) => ['OUVERT', 'EN_COURS'].includes(i.statut)).length,
          mttrMinutes: mttr,
          mttaMinutes: mtta,
          co2TotalTonnes: Math.round(((co2GeKg + co2CeetKg) / 1000) * 10) / 10,
          co2GasoilTonnes: Math.round((co2GeKg / 1000) * 10) / 10,
          co2CeetTonnes: Math.round((co2CeetKg / 1000) * 10) / 10,
          co2EviteTonnes: Math.round(((solaireKwh * cf.reseauKgCO2Kwh) / 1000) * 10) / 10,
        },
        serieMensuelle: Array.from(serie.values()).map((s) => ({
          mois: s.mois, coutGasoil: Math.round(s.coutGasoil), coutCeet: Math.round(s.coutCeet), gasoilLitres: Math.round(s.gasoilLitres),
        })),
        parRegion: Array.from(parRegion.values())
          .map((r) => ({ ...r, coutEnergie: Math.round(r.coutEnergie), gasoilLitres: Math.round(r.gasoilLitres) }))
          .sort((a, b) => b.coutEnergie - a.coutEnergie),
        topSitesCouteux: Array.from(parSite.values())
          .map((s) => ({ ...s, coutEnergie: Math.round(s.coutEnergie) }))
          .sort((a, b) => b.coutEnergie - a.coutEnergie)
          .slice(0, 10),
      },
    });
  } catch (err) { next(err); }
}

/**
 * Empreinte carbone du parc (tCO₂) sur N mois, dérivée des relevés d'énergie :
 * gasoil GE (scope 1) + réseau CEET (scope 2), et émissions évitées par le solaire.
 */
export async function getEmpreinteCarbone(req: Request, res: Response, next: NextFunction) {
  try {
    const mois = req.query.mois ? Math.max(1, Math.min(24, parseInt(String(req.query.mois), 10))) : 6;
    res.json({ success: true, data: await computeEmpreinteCarbone({ mois }) });
  } catch (err) { next(err); }
}

/** Fiabilité des GE par marque (pannes rapportées au parc + MTBF). */
export async function getFiabiliteGE(req: Request, res: Response, next: NextFunction) {
  try {
    const jours = req.query.jours ? parseInt(String(req.query.jours), 10) : 180;
    const data = await geReliabilityByMarque({ jours });
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

/** Conformité SLA par prestataire (respect délais + préventif, pénalités). */
export async function getSlaPrestataires(req: Request, res: Response, next: NextFunction) {
  try {
    const jours = req.query.jours ? parseInt(String(req.query.jours), 10) : 90;
    const rapport = await computeSla({ jours });

    // Un compte PRESTATAIRE (superviseur) ne voit que SA ligne : ses propres
    // indicateurs et pénalités — jamais ceux des concurrents. Le total de
    // pénalités est recalculé sur ce périmètre (le total parc en dirait trop).
    const me = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { prestataireId: true } });
    if (me?.prestataireId) {
      const miennes = rapport.parPrestataire.filter((p) => p.prestataireId === me.prestataireId);
      return res.json({
        success: true,
        data: {
          ...rapport,
          parPrestataire: miennes,
          penaliteTotaleFCFA: miennes.reduce((s, p) => s + p.penaliteFCFA, 0),
        },
      });
    }
    res.json({ success: true, data: rapport });
  } catch (err) { next(err); }
}

/**
 * Rapport gardiennage : par société, sites gardés et présence de l'agent lors
 * des interventions clôturées (déclaration « Agent présent » du technicien).
 */
export async function getRapportGardiennage(req: Request, res: Response, next: NextFunction) {
  try {
    const jours = Math.max(1, parseInt((req.query.jours as string) ?? '90'));
    const since = new Date(Date.now() - jours * 86400000);

    const societes = await prisma.prestataire.findMany({
      where: { isGardiennage: true, isActive: true },
      select: {
        id: true, nom: true, contactTechnique: true,
        sitesGardes: { where: { isActive: true }, select: { id: true, code: true, hasGardien: true, gardiennageNuitSeulement: true } },
      },
      orderBy: { nom: 'asc' },
    });

    // Postes de NUIT : hors plage (défaut 18h→6h GMT), l'absence est normale —
    // la déclaration est classée « hors plage » et ne pèse pas dans le taux.
    const nuitDebut = getNum('gardiennage.nuitDebutHeure', 18);
    const nuitFin = getNum('gardiennage.nuitFinHeure', 6);
    const dansPlageNuit = (d: Date | null): boolean => {
      if (!d) return true; // date inconnue : on ne présume pas, la déclaration compte
      const h = d.getUTCHours();
      // Plage qui traverse minuit (18→6) ou non (ex. 0→8).
      return nuitDebut > nuitFin ? (h >= nuitDebut || h < nuitFin) : (h >= nuitDebut && h < nuitFin);
    };

    const data = await Promise.all(societes.map(async (soc) => {
      // Seuls les sites où un gardien est effectivement déclaré comptent : une
      // absence sur un site sans poste de gardien ne doit pas pénaliser la société.
      const sitesAvecGardien = soc.sitesGardes.filter((s) => s.hasGardien);
      const siteIds = sitesAvecGardien.map((s) => s.id);
      const nuitSeule = new Set(sitesAvecGardien.filter((s) => s.gardiennageNuitSeulement).map((s) => s.id));
      const [maint, inc, deps] = siteIds.length ? await Promise.all([
        prisma.maintenance.findMany({
          where: { siteId: { in: siteIds }, statut: 'TERMINEE', dateFin: { gte: since } },
          select: { agentPresent: true, siteId: true, dateFin: true },
        }),
        prisma.incident.findMany({
          where: { siteId: { in: siteIds }, dateResolution: { gte: since } },
          select: { agentPresent: true, siteId: true, dateResolution: true },
        }),
        prisma.depotage.findMany({
          where: { siteId: { in: siteIds }, dateDepotage: { gte: since } },
          select: { agentPresent: true, siteId: true, dateDepotage: true },
        }),
      ]) : [[], [], []];
      const decls = [
        ...maint.map((x) => ({ v: x.agentPresent, siteId: x.siteId, quand: x.dateFin })),
        ...inc.map((x) => ({ v: x.agentPresent, siteId: x.siteId, quand: x.dateResolution })),
        ...deps.map((x) => ({ v: x.agentPresent, siteId: x.siteId, quand: x.dateDepotage })),
      ];
      // Une déclaration sur un site « nuit seulement » ne compte dans le taux
      // que si le passage a eu lieu PENDANT le poste. Un « présent » de jour
      // reste hors plage aussi : l'agent n'était pas censé y être, la mesure
      // ne veut rien dire pour le contrat.
      const comptees = decls.filter((d) => !nuitSeule.has(d.siteId) || dansPlageNuit(d.quand));
      const horsPlage = decls.length - comptees.length;
      const presents = comptees.filter((d) => d.v === true).length;
      const absents = comptees.filter((d) => d.v === false).length;
      const nonRenseigne = comptees.filter((d) => d.v == null).length;
      const renseignes = presents + absents;
      return {
        prestataireId: soc.id,
        nom: soc.nom,
        contactTechnique: soc.contactTechnique,
        nbSites: sitesAvecGardien.length,
        nbSitesNuit: nuitSeule.size,
        interventions: decls.length,
        presents, absents, nonRenseigne, horsPlage,
        tauxAbsencePct: renseignes ? Math.round((absents / renseignes) * 100) : null,
      };
    }));

    // Sites avec gardien déclaré mais sans société rapprochée (reste à normaliser).
    const orphelins = await prisma.site.count({
      where: { isActive: true, hasGardien: true, gardiennagePrestataireId: null },
    });

    res.json({ success: true, data: { periodeJours: jours, societes: data, sitesNonRattaches: orphelins } });
  } catch (err) { next(err); }
}

const MOIS_LABELS = ['', 'Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];

/** Bornes de période du bilan carburant : jour plein, fin bornée à maintenant. */
function bornesBilan(req: Request): { debut: Date; fin: Date } {
  const { debut, fin } = req.query as Record<string, string>;
  const d = debut ? new Date(`${debut}T00:00:00.000Z`) : null;
  // La borne de fin est INCLUSIVE (fin de journée) : « au 31 » veut dire 31 compris.
  const f = fin ? new Date(`${fin}T23:59:59.999Z`) : null;
  if (!d || !f || Number.isNaN(d.getTime()) || Number.isNaN(f.getTime())) {
    throw new AppError('Période invalide : paramètres debut et fin requis (AAAA-MM-JJ).', 400);
  }
  if (f <= d) throw new AppError('La fin de période doit suivre le début.', 400);
  const maintenant = new Date();
  return { debut: d, fin: f > maintenant ? maintenant : f };
}

/**
 * Portée des bilans : un compte prestataire ne voit que les sites de SES lots
 * (même schéma que le rapport de disponibilité) — les internes voient le parc.
 * La clé de cache est l'utilisateur : deux prestataires ne partagent jamais
 * une entrée mémoïsée.
 */
async function porteeBilan(req: Request): Promise<{ where: Record<string, unknown>; cle: string } | undefined> {
  const perimetre = await sitePerimetre(req.user!.id);
  return isRestreint(perimetre) ? { where: perimetre, cle: req.user!.id } : undefined;
}

/**
 * Bilan carburant sur période : stock aux deux bornes, consommation par
 * conservation, détail par site, courbe 12 mois.
 */
export async function getBilanCarburant(req: Request, res: Response, next: NextFunction) {
  try {
    const { debut, fin } = bornesBilan(req);
    const data = await bilanCarburant(debut, fin, (req.query.region as string) || undefined, await porteeBilan(req));
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function exportBilanCarburant(req: Request, res: Response, next: NextFunction) {
  try {
    const { debut, fin } = bornesBilan(req);
    const b = await bilanCarburant(debut, fin, (req.query.region as string) || undefined, await porteeBilan(req));
    await auditLog(req.user!.id, 'EXPORT', 'bilan_carburant', undefined, { debut, fin }, req);
    await sendTabular(res, req.params.format, 'bilan-carburant', 'Bilan carburant sur période', [
      {
        name: 'Par site',
        columns: [
          { header: 'Site', key: 'nom', width: 24 },
          { header: 'Code', key: 'code', width: 14 },
          { header: 'Région', key: 'region', width: 16 },
          { header: 'Stock début (L)', key: 'stockDebut', width: 15 },
          { header: 'Livré (L)', key: 'livre', width: 12 },
          { header: 'Transferts/purges (L)', key: 'mouvements', width: 18 },
          { header: 'Stock fin (L)', key: 'stockFin', width: 14 },
          { header: 'Consommation (L)', key: 'conso', width: 16 },
          { header: 'Théorique (L)', key: 'consoTheorique', width: 14 },
          { header: 'Écart (L)', key: 'ecart', width: 12 },
          { header: 'Mesure', key: 'motifNonMesure', width: 34 },
        ],
        rows: b.lignes.map((l) => ({
          ...l,
          stockDebut: l.stockDebut ?? '', stockFin: l.stockFin ?? '',
          conso: l.conso ?? '', ecart: l.ecart ?? '',
          motifNonMesure: l.motifNonMesure ?? 'Mesuré',
        })) as unknown as Record<string, unknown>[],
      },
      {
        name: 'Courbe 12 mois',
        columns: [
          { header: 'Mois', key: 'label', width: 16 },
          { header: 'Livré (L)', key: 'livre', width: 14 },
          { header: 'Consommé mesuré (L)', key: 'conso', width: 20 },
          { header: 'Sites mesurés', key: 'nbSitesMesures', width: 14 },
        ],
        rows: b.courbe.map((c) => ({
          label: `${MOIS_LABELS[c.mois]} ${c.annee}`,
          livre: c.livre, conso: c.conso ?? '', nbSitesMesures: `${c.nbSitesMesures}/${c.nbSites}`,
        })) as unknown as Record<string, unknown>[],
      },
    ],
    `Du ${debut.toLocaleDateString('fr-FR')} au ${fin.toLocaleDateString('fr-FR')} · ` +
    `stock ${b.totaux.stockDebutLitres.toLocaleString('fr-FR')} → ${b.totaux.stockFinLitres.toLocaleString('fr-FR')} L · ` +
    `livré ${b.totaux.livreLitres.toLocaleString('fr-FR')} L (dont ${b.totaux.livreSitesRelevesLitres.toLocaleString('fr-FR')} L aux sites relevés) · consommé ${b.totaux.consoLitres.toLocaleString('fr-FR')} L ` +
    `(${b.totaux.nbSitesMesures}/${b.totaux.nbSites} sites mesurés) · ` +
    // Un export circule sans son écran : il doit porter sa méthode.
    (b.methode === 'BILAN_MATIERE'
      ? 'méthode bilan matière validée 07/09/2026 (frontières interpolées)'
      : 'méthode conservation aux bornes - période libre, stocks en report de jauge'));
  } catch (err) { next(err); }
}

/** Bilan énergie commerciale (CEET) sur période : index aux bornes, conso, courbe 12 mois. */
export async function getBilanEnergie(req: Request, res: Response, next: NextFunction) {
  try {
    const { debut, fin } = bornesBilan(req);
    const data = await bilanEnergie(debut, fin, (req.query.region as string) || undefined, await porteeBilan(req));
    // Compte prestataire : les kWh restent (exploitation), les FCFA et le prix
    // du kWh NÉGOCIÉ partent — structure de coûts interne de l'opérateur.
    if (await estPrestataire(req.user!.id)) {
      return res.json({
        success: true,
        data: {
          ...data,
          prixKwh: null,
          totaux: { ...data.totaux, coutFCFA: null },
          lignes: data.lignes.map((l) => ({ ...l, coutFCFA: null })),
          courbe: data.courbe.map((p) => ({ ...p, coutFCFA: null })),
        },
      });
    }
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function exportBilanEnergie(req: Request, res: Response, next: NextFunction) {
  try {
    const { debut, fin } = bornesBilan(req);
    const b = await bilanEnergie(debut, fin, (req.query.region as string) || undefined, await porteeBilan(req));
    await auditLog(req.user!.id, 'EXPORT', 'bilan_energie', undefined, { debut, fin }, req);
    await sendTabular(res, req.params.format, 'bilan-energie', 'Bilan énergie CEET sur période', [
      {
        name: 'Par site',
        columns: [
          { header: 'Site', key: 'nom', width: 24 },
          { header: 'Code', key: 'code', width: 14 },
          { header: 'Région', key: 'region', width: 16 },
          { header: 'Index début (kWh)', key: 'indexDebut', width: 16 },
          { header: 'Index fin (kWh)', key: 'indexFin', width: 16 },
          { header: 'Consommation (kWh)', key: 'consoKwh', width: 18 },
          { header: 'Coût (FCFA)', key: 'coutFCFA', width: 14 },
          { header: 'Relevés', key: 'nbReleves', width: 10 },
          { header: 'Source', key: 'sourceLabel', width: 34 },
        ],
        rows: b.lignes.map((l) => ({
          ...l,
          indexDebut: l.indexDebut ?? '', indexFin: l.indexFin ?? '',
          consoKwh: l.consoKwh ?? '', coutFCFA: l.coutFCFA ?? '',
          sourceLabel: l.source === 'index' ? 'Delta index compteur' : l.motif ?? '',
        })) as unknown as Record<string, unknown>[],
      },
      {
        name: 'Courbe 12 mois',
        columns: [
          { header: 'Mois', key: 'label', width: 16 },
          { header: 'Conso index (kWh)', key: 'consoKwh', width: 18 },
          { header: 'Conso déclarée (kWh)', key: 'declareKwh', width: 20 },
          { header: 'Coût (FCFA)', key: 'coutFCFA', width: 14 },
          { header: 'Sites mesurés', key: 'nbSitesMesures', width: 14 },
        ],
        rows: b.courbe.map((c) => ({
          label: `${MOIS_LABELS[c.mois]} ${c.annee}`,
          consoKwh: c.consoKwh ?? '', declareKwh: c.declareKwh, coutFCFA: c.coutFCFA,
          nbSitesMesures: `${c.nbSitesMesures}/${c.nbSites}`,
        })) as unknown as Record<string, unknown>[],
      },
    ],
    `Du ${debut.toLocaleDateString('fr-FR')} au ${fin.toLocaleDateString('fr-FR')} · ` +
    `${b.totaux.consoKwh.toLocaleString('fr-FR')} kWh · ${b.totaux.coutFCFA.toLocaleString('fr-FR')} FCFA · ` +
    `${b.totaux.nbSitesMesures}/${b.totaux.nbSites} sites au delta d'index (tarif ${b.prixKwh} FCFA/kWh)`);
  } catch (err) { next(err); }
}
