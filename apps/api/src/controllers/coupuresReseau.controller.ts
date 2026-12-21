import { Request, Response, NextFunction } from 'express';
import ExcelJS from 'exceljs';
import { Readable } from 'stream';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../utils/AppError';
import { paginate } from '../utils/paginator';
import { getNum } from '../services/settings.service';
import { triListe } from '../utils/triListe';
import { auditLog } from '../services/audit.service';
import { sitePerimetre, isRestreint, assertSiteInPerimetre } from '../utils/perimetre';
import { descendantsTransmission } from '../utils/transmission';
import { genererReference, alignerCompteur } from '../services/reference.service';

/**
 * Événement temps réel « les coupures ont changé » (namespace /supervision) :
 * le web invalide ses requêtes à la seconde au lieu d'attendre le poll 60 s.
 * Best-effort - ne bloque jamais la mutation qui l'émet.
 */
export function emettreCoupuresChangees(detail: Record<string, unknown> = {}): void {
  try {
    io.of('/supervision').emit('coupures:changees', { ...detail, a: Date.now() });
  } catch (e) {
    logger.warn('[coupures] émission temps réel échouée:', e);
  }
}

/**
 * Auto-réparation du compteur de références INC : après un import de données
 * réelles, des incidents existent avec des références jamais passées par le
 * compteur - la première création suivante part en conflit unique (P2002,
 * « valeur déjà existante »). On rattrape alors le compteur sur le max
 * existant et on rejoue UNE fois la transaction.
 */
async function avecRattrapageReferenceInc<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const annee = new Date().getFullYear();
      const derniere = await prisma.incident.findFirst({
        where: { reference: { startsWith: `INC-${annee}-` } },
        orderBy: { reference: 'desc' },
        select: { reference: true },
      });
      const num = parseInt(derniere?.reference?.split('-')[2] ?? '0', 10) || 0;
      logger.warn(`[coupures] compteur INC en retard (référence max existante n°${num}) - rattrapage puis nouvelle tentative`);
      await alignerCompteur(prisma, 'INC', annee, num);
      return fn();
    }
    throw e;
  }
}
import { notifierIncidentCoupure, rendreTemplate } from '../services/sms.service';
import { notificationService } from '../services/notifications.service';
import { sendTabular, EXPORT_MAX, TabularSheet } from '../utils/exporter';
import { setXlsxHeaders } from '../utils/excel';
import { construireClasseurCoupures, COLONNES_DETAIL, LIBELLES_ALARME, fmtDuree } from '../services/coupuresExport.service';
import { logger } from '../utils/logger';
import { Intervalle, minutesUnion, minutesUnionParCle, pousser } from '../utils/intervals';
import { io } from '../server';
import { filtreZone } from '../utils/filtreZone';

export const TECHNOLOGIES = ['2G', '3G', '4G', '5G', 'SITE'] as const;

const minutesEntre = (debut: Date, fin: Date) => Math.max(0, Math.round((fin.getTime() - debut.getTime()) / 60_000));

/**
 * Fragment « aval » PRÉ-FORMATÉ des SMS de coupure : jusqu'à 3 sites, on les
 * NOMME (le destinataire sait immédiatement qui est touché) ; au-delà, le
 * compte — un SMS n'est pas une liste. Vide si aucun aval.
 */
function fragmentAval(noms: string[], forme: 'impactes' | 'retablis'): string {
  if (!noms.length) return '';
  const s = noms.length > 1 ? 's' : '';
  const libelle = forme === 'impactes' ? `impacté${s}` : `également rétabli${s}`;
  // Formulation directe : les noms d'abord, le verbe ensuite — plus court et
  // plus naturel à lire qu'une étiquette (« sites aval impactés : … »).
  if (noms.length <= 3) return ` (${noms.join(', ')} ${libelle})`;
  return ` (+${noms.length} sites aval ${forme === 'impactes' ? 'impactés' : 'également rétablis'})`;
}

/**
 * Fragment « technicien contacté » PRÉ-FORMATÉ pour les SMS de coupure — même
 * convention que {impactes} : le gabarit n'a pas à gérer le cas vide. Le nom
 * n'apparaît que s'il a été saisi (prise en charge ou fiche de la coupure).
 */
function fragmentTechnicien(nom?: string | null): string {
  const n = nom?.trim();
  return n ? ` Technicien contacté : ${n}.` : '';
}

// CLASSIFICATION : alarmes d'infrastructure (atelier d'énergie, groupe
// électrogène, environnement) → indisponibilité pré-classée PASSIF
// (responsabilité O&M) ; le technicien affine à la résolution.
const ALARMES_PASSIVES = new Set(['AE', 'GE', 'EN']);

// MESURE : l'ENVIRONNEMENT (EN : climatisation, température, intrusion…) est
// une cause passive DISTINCTE de l'énergie — le compter dans « part énergie »
// surévaluait celle-ci. Les deux parts sont donc mesurées séparément.
export const ALARMES_ENERGIE = new Set(['AE', 'GE']);
export const ALARMES_ENVIRONNEMENT = new Set(['EN']);

/**
 * Aiguillage des coupures LOCALES encore en cours, site par site :
 * — SITE ENTIER tombé (ligne SITE, ou les 4 technos down) → l'énergie est la
 *   cause probable : UN incident terrain (groupé par site) dispatché par SMS
 *   aux contacts du prestataire PASSIF du lot ;
 * — coupure PARTIELLE (le site est alimenté) → pas d'incident : simple
 *   notification SMS aux équipes ACTIVES (radio/transmission), une seule fois.
 * Les coupures héritées (impact aval) ne génèrent ni incident ni notification :
 * le travail est sur le site origine.
 */
export async function rattacherIncidentsCoupures(userId: string, siteIds?: string[]): Promise<number> {
  // Scopé aux sites RÉELLEMENT touchés par l'opération courante : sans cela une
  // simple saisie balayait tout le parc (incidents et SMS sur des sites tiers,
  // hors périmètre de l'auteur, et N+1 sur des centaines de sites).
  const orphelines = await prisma.coupureReseau.findMany({
    where: {
      dateFin: null, origine: 'LOCALE', incidentId: null,
      ...(siteIds?.length ? { siteId: { in: siteIds } } : {}),
    },
    include: { site: { select: { nom: true } } },
    orderBy: { dateDebut: 'asc' },
  });
  if (!orphelines.length) return 0;

  const parSite = new Map<string, typeof orphelines>();
  for (const c of orphelines) {
    const l = parSite.get(c.siteId) ?? [];
    l.push(c);
    parSite.set(c.siteId, l);
  }

  let crees = 0;
  for (const [siteId, coupures] of parSite) {
    const technos = [...new Set(coupures.map((c) => c.technologie))];
    const siteEntier = technos.includes('SITE')
      || ['2G', '3G', '4G', '5G'].every((t) => technos.includes(t));

    if (!siteEntier) {
      // Partiel → ACTIF par nature (le site est alimenté). Notification unique.
      await prisma.coupureReseau.updateMany({
        where: { id: { in: coupures.map((c) => c.id) }, causeCategorie: null, typeAlarme: { notIn: [...ALARMES_PASSIVES] } },
        data: { causeCategorie: 'ACTIF' },
      });
      // Verrou + marquage AVANT l'envoi, dans une transaction : deux imports
      // concurrents sur le même site lisaient tous deux notifieeActif=false et
      // envoyaient chacun le SMS (double notification payante). On réserve
      // atomiquement les lignes à notifier (updateMany conditionnel) ; seul le
      // gagnant obtient une liste non vide et envoie.
      const reserves = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'inc:' + siteId})::bigint)`;
        const aNotifier = coupures.filter((c) => !c.notifieeActif).map((c) => c.id);
        if (!aNotifier.length) return 0;
        const r = await tx.coupureReseau.updateMany({
          where: { id: { in: aNotifier }, notifieeActif: false },
          data: { notifieeActif: true },
        });
        return r.count;
      });
      if (reserves > 0) {
        await notifierIncidentCoupure(
          siteId,
          rendreTemplate('sms.tpl.coupurePartielle', {
            technos: technos.join('/'),
            site: coupures[0].site.nom,
            technicien: fragmentTechnicien(coupures.find((c) => c.technicienContacte)?.technicienContacte),
          }),
          'COUPURE_PARTIELLE_NOC',
          'ACTIVE',
          'coupures'
        );
      }
      continue;
    }

    // Lecture + création + rattachement sous VERROU consultatif par site, dans
    // une seule transaction : sinon deux imports concurrents créaient deux
    // incidents CRITIQUE pour la même panne, et le second updateMany laissait le
    // premier incident OUVERT sans aucune coupure — jamais clôturable.
    const { incident, cree } = await avecRattrapageReferenceInc(() => prisma.$transaction(async (tx) => {
      // $executeRaw (pas $queryRaw) : pg_advisory_xact_lock renvoie `void`, que
      // Prisma refuse de désérialiser — l'import entier tombait en 500.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'inc:' + siteId})::bigint)`;
      // `some: { dateFin: null }` : un incident dont toutes les coupures sont
      // rétablies ne doit PAS être recyclé (sa dateOuverture ferait exploser le
      // MTTR et les pénalités de délai).
      const existant = await tx.incident.findFirst({
        where: { siteId, statut: { in: ['OUVERT', 'EN_COURS'] }, coupures: { some: { dateFin: null } } },
        select: { id: true, reference: true },
      });
      if (existant) {
        await tx.coupureReseau.updateMany({ where: { id: { in: coupures.map((c) => c.id) } }, data: { incidentId: existant.id } });
        return { incident: existant, cree: false };
      }
      const nouveau = await tx.incident.create({
        data: {
          reference: await genererReference(tx, 'INC', new Date()),
          siteId,
          type: 'COUPURE_TOTALE',
          severite: 'CRITIQUE',
          // « Site entier » dit déjà que tout est coupé : on n'énumère les
          // technologies QUE lorsque le site entier est déduit des quatre
          // technos tombées (sinon on écrivait « coupure SITE », voire
          // « coupure 3G/SITE » quand une ligne partielle coexistait).
          description: `Site entier hors service${
            technos.includes('SITE') ? '' : ` (coupure ${technos.join('/')})`
          } signalé par le NOC${coupures[0].typeAlarme ? ` - alarme ${LIBELLES_ALARME[coupures[0].typeAlarme] ?? coupures[0].typeAlarme}` : ''}.`,
          declarePar: userId,
          // L'incident s'ouvre au DÉBUT réel de la panne, pas au moment de la
          // saisie : le NOC insère souvent APRÈS coup (début rétroactif) —
          // sinon le MTTR est faux et une clôture antérieure à la saisie
          // violait la contrainte résolution ≥ ouverture. Borné à maintenant.
          dateOuverture: new Date(Math.min(...coupures.map((c) => c.dateDebut.getTime()), Date.now())),
        },
        select: { id: true, reference: true },
      });
      await tx.coupureReseau.updateMany({ where: { id: { in: coupures.map((c) => c.id) } }, data: { incidentId: nouveau.id } });
      return { incident: nouveau, cree: true };
    }));

    if (cree) {
      crees++;
      io.of('/supervision').emit('incident:created', { id: incident.id, siteId });
      // Ampleur de la chaîne dans le SMS ({impactes}) : sites aval distincts
      // dont l'héritée ouverte pointe sur une des coupures racines notifiées.
      // Les héritées sont créées/marquées AVANT cet aiguillage (saisie comme
      // import), le compte est donc déjà juste au moment de l'envoi.
      const aval = await prisma.coupureReseau.findMany({
        where: { coupureOrigineId: { in: coupures.map((c) => c.id) }, dateFin: null },
        select: { siteId: true, site: { select: { nom: true } } },
        distinct: ['siteId'],
      });
      const impactes = fragmentAval(aval.map((a) => a.site.nom), 'impactes');
      await notifierIncidentCoupure(
        siteId,
        rendreTemplate('sms.tpl.siteHorsService', {
          site: coupures[0].site.nom,
          reference: incident.reference ?? '',
          impactes,
          technicien: fragmentTechnicien(coupures.find((c) => c.technicienContacte)?.technicienContacte),
        }),
        'INCIDENT_COUPURE_NOC',
        'PASSIVE'
      );
      // Push in-app/FCM aux TECHNICIENS passifs du lot : gratuit, lien direct
      // vers l'incident — double le SMS sans coût passerelle.
      try {
        const lot = await prisma.site.findUnique({
          where: { id: siteId },
          select: { lot: { select: { assignments: { select: { prestataireId: true, scope: true } } } } },
        });
        const prestas = (lot?.lot?.assignments ?? [])
          .filter((a) => a.scope === 'PASSIVE' || a.scope === 'LES_DEUX')
          .map((a) => a.prestataireId);
        if (prestas.length) {
          const techs = await prisma.user.findMany({
            where: { role: 'TECHNICIEN', isActive: true, prestataireId: { in: prestas } },
            select: { id: true },
          });
          await Promise.all(techs.map((t) => notificationService.sendToUser(t.id, {
            title: `🔴 ${coupures[0].site.nom} hors service`,
            body: `Incident ${incident!.reference ?? ''} créé par le NOC - intervention terrain requise.`,
            data: { incidentId: incident!.id, type: 'incident' },
          })));
        }
      } catch (e) {
        // Le push ne doit jamais faire échouer la création de l'incident —
        // mais un échec systématique doit rester visible dans les logs.
        logger.warn('[coupures] push technicien échoué:', e);
      }
    }
    // Pré-classement : alarme énergie → PASSIF (affinable à la résolution).
    const passives = coupures.filter((c) => c.typeAlarme && ALARMES_PASSIVES.has(c.typeAlarme));
    if (passives.length) {
      await prisma.coupureReseau.updateMany({
        where: { id: { in: passives.map((c) => c.id) }, causeCategorie: null },
        data: { causeCategorie: 'PASSIF' },
      });
    }
  }
  return crees;
}

/**
 * Détection des coupures HÉRITÉES à l'import : le rapport NOC liste chaque site
 * impacté sur sa propre ligne — les lignes qui partagent EXACTEMENT les mêmes
 * début/fin sont groupées, et si un site du groupe est l'ancêtre de transmission
 * des autres (topologie), les descendants sont reclassés HERITEE, liés à la
 * ligne racine. Elles sortent alors du circuit incident/SMS et de l'imputation
 * SLA. Une ligne déjà rattachée à un incident n'est jamais reclassée (pas
 * d'incident orphelin) ; une topologie incomplète laisse simplement les lignes
 * locales — jamais pire que l'existant.
 */
async function detecterHeriteesImport(depuis?: Date): Promise<number> {
  const [candidates, sites] = await Promise.all([
    prisma.coupureReseau.findMany({
      // Bornée à la fenêtre RÉELLEMENT importée : sans borne, chaque import
      // rejouait le classement sur toute la table — un mois déjà facturé
      // changeait de pénalités (reclassement HERITEE rétroactif), et le scan
      // intégral devenait le point chaud de l'import.
      where: { origine: 'LOCALE', ...(depuis ? { dateDebut: { gte: depuis } } : {}) },
      select: { id: true, siteId: true, technologie: true, dateDebut: true, dateFin: true, incidentId: true },
    }),
    prisma.site.findMany({ where: { isActive: true }, select: { id: true, parentTransmissionId: true } }),
  ]);
  const parentDe = new Map(sites.map((s) => [s.id, s.parentTransmissionId]));

  // Groupes par fenêtre exacte (le rapport duplique début/fin à la minute près).
  const groupes = new Map<string, typeof candidates>();
  for (const c of candidates) {
    const cle = `${c.dateDebut.getTime()}|${c.dateFin ? c.dateFin.getTime() : 'ouverte'}`;
    const g = groupes.get(cle); if (g) g.push(c); else groupes.set(cle, [c]);
  }

  const maj: { id: string; coupureOrigineId: string }[] = [];
  for (const groupe of groupes.values()) {
    const parSite = new Map<string, typeof candidates>();
    for (const c of groupe) { const l = parSite.get(c.siteId); if (l) l.push(c); else parSite.set(c.siteId, [c]); }
    if (parSite.size < 2) continue;

    for (const [siteId, lignes] of parSite) {
      // Ancêtre de transmission le plus proche présent dans le même groupe.
      let racineSiteId: string | null = null;
      let cur = parentDe.get(siteId) ?? null;
      for (let i = 0; i < 100 && cur; i++) {
        if (parSite.has(cur)) { racineSiteId = cur; break; }
        cur = parentDe.get(cur) ?? null;
      }
      if (!racineSiteId) continue;
      const lignesRacine = parSite.get(racineSiteId)!;
      // La propagation à l'aval n'a de sens que si l'ancêtre est ENTIÈREMENT
      // tombé (perte d'énergie → perte du lien). Une coupure PARTIELLE de
      // l'amont (une techno down, site alimenté) laisse la transmission en
      // service : les lignes aval sont des pannes LOCALES, pas des héritées.
      // Sans ce contrôle, une simple coïncidence de fenêtre (l'opérateur
      // horodate un lot à la même minute) masquait une panne locale réelle
      // (ni incident, ni imputation SLA). Règle alignée sur createCoupure et
      // rattacherIncidentsCoupures.
      const technosRacine = new Set(lignesRacine.map((l) => l.technologie));
      const racineSiteEntier = technosRacine.has('SITE')
        || ['2G', '3G', '4G', '5G'].every((t) => technosRacine.has(t));
      if (!racineSiteEntier) continue;
      const racine = lignesRacine.find((l) => l.technologie === 'SITE') ?? lignesRacine[0];
      for (const l of lignes) {
        if (l.incidentId) continue; // incident déjà dispatché → on ne réécrit pas l'histoire
        maj.push({ id: l.id, coupureOrigineId: racine.id });
      }
    }
  }

  for (let i = 0; i < maj.length; i += 100) {
    await prisma.$transaction(
      maj.slice(i, i + 100).map((m) =>
        prisma.coupureReseau.update({
          where: { id: m.id },
          data: { origine: 'HERITEE', coupureOrigineId: m.coupureOrigineId },
        })
      )
    );
  }
  return maj.length;
}

/**
 * Clôture RÉCURSIVE de l'arbre des coupures héritées (A→B→C…) : la détection
 * crée des chaînes, or la cascade ne descendait qu'un niveau — les héritées de
 * second rang restaient ouvertes à vie et faisaient dériver la disponibilité.
 */
export async function cloturerHeriteesRecursif(
  tx: Prisma.TransactionClient,
  racineIds: string[],
  fin: Date,
  actions?: string | null
): Promise<number> {
  let niveau = racineIds;
  let total = 0;
  for (let profondeur = 0; profondeur < 50 && niveau.length; profondeur++) {
    const enfants = await tx.coupureReseau.findMany({
      where: { coupureOrigineId: { in: niveau }, dateFin: null },
      select: { id: true, dateDebut: true },
    });
    if (!enfants.length) break;
    for (const e of enfants) {
      // Une héritée peut avoir été saisie avec un début postérieur à la fin de
      // la racine : on borne à son propre début (downtime 0) — la contrainte
      // date_fin >= date_debut refuserait l'écriture sinon.
      const finEffective = fin < e.dateDebut ? e.dateDebut : fin;
      await tx.coupureReseau.update({
        where: { id: e.id },
        data: {
          dateFin: finEffective,
          downtimeMinutes: minutesEntre(e.dateDebut, finEffective),
          ...(actions ? { actions } : {}),
        },
      });
    }
    total += enfants.length;
    niveau = enfants.map((e) => e.id);
  }
  return total;
}

/**
 * Rebouclage coupure → incident : quand la DERNIÈRE coupure ouverte d'un
 * incident est rétablie, l'incident ne doit plus rester OUVERT (sinon escalade
 * horaire et SMS de situation à perpétuité, et recyclage par une panne ultérieure).
 */
/**
 * Push in-app/FCM aux techniciens PASSIFS du lot quand un incident se résout
 * SANS intervention (rétablissement constaté par le NOC) : un technicien en
 * route sait que le déplacement est inutile. Contenu éditable (modèle
 * notif.tpl.incidentResoluAuto). Best-effort - jamais bloquant.
 */
export async function notifierResolutionAutomatique(incidentId: string | null): Promise<void> {
  if (!incidentId) return;
  try {
    const inc = await prisma.incident.findUnique({
      where: { id: incidentId },
      select: {
        id: true, reference: true, dateIntervention: true, siteId: true, dureeCoupureMinutes: true,
        site: { select: { nom: true, lot: { select: { assignments: { select: { prestataireId: true, scope: true } } } } } },
      },
    });
    // Une vraie intervention a eu lieu : la clôture terrain suit son cours.
    if (!inc || inc.dateIntervention) return;

    // SMS « site rétabli » — SYMÉTRIQUE du SMS d'alerte : mêmes destinataires
    // (contacts passifs du lot), envoyé UNE fois à la résolution automatique.
    // Garde anti-rebond : pas de SMS sous le seuil (site qui « clignote »),
    // réglable sans redéploiement ; 0 = fonction coupée.
    const seuilMin = getNum('sms.retabliMinMinutes', 15);
    const duree = inc.dureeCoupureMinutes ?? 0;
    if (seuilMin > 0 && duree >= seuilMin) {
      const dureeTxt = duree < 60
        ? `${duree} min`
        : `${Math.floor(duree / 60)} h${duree % 60 ? ` ${duree % 60} min` : ''}`;
      // Aval rétabli avec la racine : SITES distincts rattachés à la racine de
      // l'incident (fermés par la même cascade) — miroir du « +N impactés »
      // du SMS d'alerte, pour que la fin d'alerte couvre tout l'événement.
      const racine = await prisma.coupureReseau.findFirst({
        where: { incidentId: inc.id },
        select: { id: true, technicienContacte: true },
      });
      const avalRetabli = racine
        ? await prisma.coupureReseau.findMany({
            where: { coupureOrigineId: racine.id },
            select: { siteId: true, site: { select: { nom: true } } }, distinct: ['siteId'],
          })
        : [];
      void notifierIncidentCoupure(
        inc.siteId,
        rendreTemplate('sms.tpl.siteRetabli', {
          site: inc.site.nom,
          reference: inc.reference ?? '',
          duree: dureeTxt,
          impactes: fragmentAval(avalRetabli.map((a) => a.site.nom), 'retablis'),
          technicien: fragmentTechnicien(racine?.technicienContacte),
        }),
        'INCIDENT_COUPURE_RETABLI',
        'PASSIVE'
      );
    }
    const prestas = (inc.site.lot?.assignments ?? [])
      .filter((a) => a.scope === 'PASSIVE' || a.scope === 'LES_DEUX')
      .map((a) => a.prestataireId);
    if (!prestas.length) return;
    const techs = await prisma.user.findMany({
      where: { role: 'TECHNICIEN', isActive: true, prestataireId: { in: prestas } },
      select: { id: true },
    });
    const corps = rendreTemplate('notif.tpl.incidentResoluAuto', { site: inc.site.nom, reference: inc.reference ?? '' });
    await Promise.all(techs.map((t) => notificationService.sendToUser(t.id, {
      title: `✅ ${inc.site.nom} rétabli`,
      body: corps,
      data: { incidentId: inc.id, type: 'incident_resolu_auto' },
    })));
  } catch (e) {
    logger.warn('[coupures] push résolution automatique échoué:', e);
  }
}

/**
 * NOYAU du reclassement racine ↔ héritée.
 *
 * Une coupure « héritée » n'a pas de qualification propre : elle emprunte la
 * cause de son amont. Tant que l'amont est ouvert, c'est juste. Dès qu'il se
 * rétablit alors que l'aval reste coupé, c'est faux — et surtout INVISIBLE :
 * les compteurs du NOC (« à qualifier », « plus ancienne en cours ») ne
 * regardent que les racines. Le site restait donc coupé sans que personne ne le
 * travaille, et son indisponibilité était imputée à un entraînement qui
 * n'existait plus.
 *
 * Promouvoir conserve l'heure de DÉBUT réelle : clôturer puis resaisir aurait
 * fragmenté l'indisponibilité et faussé l'ARCEP.
 *
 * @returns le nombre de lignes promues.
 */
export async function promouvoirHeriteesOrphelines(
  db: Prisma.TransactionClient | typeof prisma,
  racineId: string,
  motif: string,
): Promise<number> {
  const restees = await db.coupureReseau.findMany({
    where: { coupureOrigineId: racineId, dateFin: null },
    select: { id: true, observations: true },
  });
  if (!restees.length) return 0;
  for (const c of restees) {
    await db.coupureReseau.update({
      where: { id: c.id },
      data: {
        origine: 'LOCALE',
        coupureOrigineId: null,
        // La trace explique au NOC pourquoi cette ligne a changé de nature :
        // sans elle, une coupure qui devient racine du jour au lendemain
        // ressemble à une erreur de la plateforme.
        observations: `${c.observations ? c.observations + '\n' : ''}${motif}`,
      },
    });
  }
  return restees.length;
}

/**
 * BALAYAGE de fin de passage OSS : toute héritée encore OUVERTE dont la racine
 * est CLÔTURÉE DEPUIS ASSEZ LONGTEMPS devient une racine.
 *
 * En fin de passage, et pas au moment où l'on clôture la racine : dans le même
 * flux, un aval peut se reconnecter juste après son amont — le promouvoir avant
 * d'avoir lu SA ligne le transformait en panne locale alors qu'il était bel et
 * bien entraîné, et faussait l'imputation de son indisponibilité.
 *
 * DÉLAI DE GRÂCE (cas remonté du terrain, 09/2026 : un site tombe, 5 avals
 * entraînés, tous correctement rattachés — puis « détachés » au moment même où
 * ils remontaient). La fin de passage ne suffit pas : un eNodeB aval ne se
 * réenregistre pas dans la même minute que son amont, il lui faut souvent
 * plusieurs passages du collecteur. Entre les deux, l'aval était encore ouvert
 * avec une racine déjà close — donc promu, détaché, et affublé d'un « cause
 * locale à qualifier » faux. On n'affranchit un aval que si son amont est
 * rétabli depuis `oss.delaiReclassementAvalMin` : au-delà, il n'est plus
 * plausible que son silence soit l'écho de l'amont.
 *
 * Passe APRÈS le re-rattachement des orphelines à une nouvelle racine : ne
 * restent donc ici que les vrais orphelins. Idempotent, il répare aussi les
 * héritées laissées orphelines par les passages précédents.
 */
export async function promouvoirOrphelinesApresRetablissement(
  db: Prisma.TransactionClient | typeof prisma,
): Promise<number> {
  const delaiMin = getNum('oss.delaiReclassementAvalMin', 20);
  // 0 = reclassement immédiat (comportement d'avant le correctif).
  const seuil = new Date(Date.now() - Math.max(0, delaiMin) * 60_000);
  const orphelines = await db.coupureReseau.findMany({
    where: {
      dateFin: null,
      origine: 'HERITEE',
      coupureOrigineId: { not: null },
      // `lt` exclut déjà les racines encore ouvertes (dateFin NULL).
      coupureOrigine: { dateFin: { lt: seuil } },
    },
    select: {
      id: true, observations: true,
      coupureOrigine: { select: { dateFin: true, site: { select: { nom: true } } } },
    },
  });
  for (const c of orphelines) {
    const fin = c.coupureOrigine?.dateFin;
    const heure = fin
      ? new Date(fin).toLocaleString('fr-FR', { timeZone: 'Africa/Lome', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      : '';
    await db.coupureReseau.update({
      where: { id: c.id },
      data: {
        origine: 'LOCALE',
        coupureOrigineId: null,
        observations: `${c.observations ? c.observations + '\n' : ''}[RECLASSÉE] L'amont ${c.coupureOrigine?.site?.nom ?? ''} est rétabli${heure ? ` le ${heure}` : ''} ; ce site est resté coupé : cause locale à qualifier.`,
      },
    });
  }
  return orphelines.length;
}

export async function resoudreIncidentSiPlusDeCoupure(
  tx: Prisma.TransactionClient,
  incidentId: string | null,
  quand: Date
): Promise<boolean> {
  if (!incidentId) return false;
  const reste = await tx.coupureReseau.count({ where: { incidentId, dateFin: null } });
  if (reste > 0) return false;
  const inc = await tx.incident.findUnique({
    where: { id: incidentId },
    select: { statut: true, dateOuverture: true, dateIntervention: true, actionCorrective: true },
  });
  if (!inc || !['OUVERT', 'EN_COURS'].includes(inc.statut)) return false;
  // La résolution ne peut pas PRÉCÉDER l'ouverture (contrainte SQL
  // incidents_resolution_apres_ouverture). Le cas réel : l'incident naît à la
  // PRISE EN CHARGE, donc APRÈS le début de la coupure — si le NOC clôture
  // ensuite avec un rétablissement antérieur à l'adoption, la résolution
  // tomberait avant l'ouverture et TOUTE la clôture partait en 500. On borne
  // à l'ouverture (durée 0) : l'incident a couvert un rétablissement déjà
  // acquis, la durée d'indisponibilité réelle vit sur la coupure.
  const quandEffectif = quand < inc.dateOuverture ? inc.dateOuverture : quand;
  // Rétabli SANS passage sur site (aucune intervention enregistrée) : le dire
  // explicitement — sinon l'incident résolu ressemble, dans les stats et à la
  // relecture, à une intervention terrain qui n'a jamais eu lieu.
  const sansIntervention = inc.dateIntervention == null;
  await tx.incident.update({
    where: { id: incidentId },
    data: {
      statut: 'RESOLU',
      dateResolution: quandEffectif,
      dureeCoupureMinutes: minutesEntre(inc.dateOuverture, quandEffectif),
      ...(sansIntervention && !inc.actionCorrective
        ? { actionCorrective: 'Rétablissement constaté par le NOC - aucune intervention terrain.' }
        : {}),
    },
  });
  return true;
}

/**
 * ESCALADE EXPLICITE au terrain d'une coupure déjà prise en charge et encore
 * ouverte (typiquement une PARTIELLE : la 4G d'un secteur est tombée, le NOC a
 * tenté un reset à distance, sans succès — il envoie quelqu'un). Crée
 * l'incident (MAJEUR pour une partielle) et prévient le terrain.
 *
 * Volontairement MANUEL : une partielle se répare le plus souvent à distance,
 * ouvrir un incident pour chacune noierait la liste et fausserait le MTTR.
 */
export async function escaladerTerrain(req: Request, res: Response, next: NextFunction) {
  try {
    const coupure = await prisma.coupureReseau.findUnique({
      where: { id: req.params.id },
      select: { id: true, siteId: true, dateFin: true, origine: true, incidentId: true, priseEnChargePar: true },
    });
    if (!coupure) throw new AppError('Coupure introuvable', 404);
    await assertSiteInPerimetre(req.user!.id, coupure.siteId);
    if (coupure.dateFin) throw new AppError('Cette coupure est rétablie - rien à envoyer au terrain.', 422);
    if (coupure.origine === 'HERITEE') {
      throw new AppError("Cette coupure est l'impact d'une panne amont : escaladez la coupure du site amont.", 422);
    }
    if (!coupure.priseEnChargePar) {
      throw new AppError('Prenez la coupure en charge avant de l\'envoyer au terrain.', 422);
    }
    if (coupure.incidentId) {
      throw new AppError('Un incident terrain est déjà rattaché à cette coupure.', 422, { incidentId: coupure.incidentId });
    }
    const moi = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { nom: true, prenom: true } });
    const nom = [moi?.prenom, moi?.nom].filter(Boolean).join(' ') || 'NOC';
    const info = await declencherTerrainRacine(coupure.id, { nom, declarePar: req.user!.id });
    if (!info) throw new AppError('Escalade impossible sur cette coupure.', 422);
    await auditLog(req.user!.id, 'UPDATE', 'coupure_reseau', coupure.id, {
      action: 'escalade_terrain',
      incidentCree: info.reutilise ? undefined : info.id,
      incidentReutilise: info.reutilise ? info.id : undefined,
    }, req);
    emettreCoupuresChangees({ action: 'escalade', coupureId: coupure.id });
    res.json({ success: true, data: info });
  } catch (err) { next(err); }
}

/**
 * Déclenche le TERRAIN pour une coupure racine ouverte : incident (ou incident
 * ouvert du site réutilisé — pas de double SMS) ouvert au début RÉEL de la
 * panne, SMS aux contacts passifs du lot + push aux techniciens.
 *
 * Site ENTIER → incident CRITIQUE (escalade manager à 30 min) ; coupure
 * PARTIELLE escaladée → MAJEUR (2 h) : une partie du site est à terre, mais le
 * site est alimenté et reste desservi - ce n'est pas la même urgence.
 * Utilisé par la prise en charge NOC, l'armement automatique, l'escalade
 * explicite d'une partielle et le filet de durée.
 */
export async function declencherTerrainRacine(
  racineId: string,
  opts: { nom: string; declarePar: string | null; motif?: string }
): Promise<{ id: string; reference: string | null; reutilise: boolean } | null> {
  const racineFull = await prisma.coupureReseau.findUnique({
    where: { id: racineId },
    select: {
      siteId: true, dateDebut: true, dateFin: true, technologie: true, frequence: true,
      secteur: true, technicienContacte: true, site: { select: { nom: true } },
    },
  });
  if (!racineFull || racineFull.dateFin) return null;
  const siteEntier = racineFull.technologie === 'SITE';
  // Libellé du périmètre réellement coupé (« 4G L800 S1 ») pour les messages.
  const perimetre = [racineFull.technologie, racineFull.frequence, racineFull.secteur].filter(Boolean).join(' ');
  const { incident, cree } = await avecRattrapageReferenceInc(() => prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'inc:' + racineFull.siteId})::bigint)`;
    const existant = await tx.incident.findFirst({
      where: { siteId: racineFull.siteId, statut: { in: ['OUVERT', 'EN_COURS'] }, coupures: { some: { dateFin: null } } },
      select: { id: true, reference: true },
    });
    if (existant) {
      await tx.coupureReseau.update({ where: { id: racineId }, data: { incidentId: existant.id } });
      return { incident: existant, cree: false };
    }
    const nouveau = await tx.incident.create({
      data: {
        reference: await genererReference(tx, 'INC', new Date()),
        siteId: racineFull.siteId,
        type: siteEntier ? 'COUPURE_TOTALE' : 'ALARME',
        severite: siteEntier ? 'CRITIQUE' : 'MAJEUR',
        description: opts.motif ?? (siteEntier
          ? (opts.declarePar
              ? `Site entier hors service - détection OSS prise en charge par ${opts.nom}.`
              : `Site entier hors service - détection OSS armée automatiquement (panne confirmée dans la durée).`)
          : `Coupure ${perimetre} (site alimenté) - intervention terrain demandée par ${opts.nom}.`),
        declarePar: opts.declarePar,
        // L'incident s'ouvre au début RÉEL de la panne (la détection peut
        // précéder l'armement) — MTTR honnête, résolution ≥ ouverture.
        dateOuverture: new Date(Math.min(racineFull.dateDebut.getTime(), Date.now())),
      },
      select: { id: true, reference: true },
    });
    await tx.coupureReseau.update({ where: { id: racineId }, data: { incidentId: nouveau.id } });
    return { incident: nouveau, cree: true };
  }));
  if (cree) {
    io.of('/supervision').emit('incident:created', { id: incident.id, siteId: racineFull.siteId });
    // SITES distincts, pas lignes : un site à deux coupures ouvertes
    // (OSS + rapport) comptait double dans le SMS.
    const avalTerrain = await prisma.coupureReseau.findMany({
      where: { coupureOrigineId: racineId, dateFin: null },
      select: { siteId: true, site: { select: { nom: true } } }, distinct: ['siteId'],
    });
    await notifierIncidentCoupure(
      racineFull.siteId,
      siteEntier
        ? rendreTemplate('sms.tpl.siteHorsService', {
            site: racineFull.site.nom,
            reference: incident.reference ?? '',
            impactes: fragmentAval(avalTerrain.map((a) => a.site.nom), 'impactes'),
            technicien: fragmentTechnicien(racineFull.technicienContacte),
          })
        : rendreTemplate('sms.tpl.partielleTerrain', {
            site: racineFull.site.nom,
            technos: perimetre,
            reference: incident.reference ?? '',
            technicien: fragmentTechnicien(racineFull.technicienContacte),
          }),
      'INCIDENT_COUPURE_NOC',
      'PASSIVE'
    );
    // Push gratuit aux techniciens passifs du lot, comme l'import NOC.
    try {
      const lot = await prisma.site.findUnique({
        where: { id: racineFull.siteId },
        select: { lot: { select: { assignments: { select: { prestataireId: true, scope: true } } } } },
      });
      const prestas = (lot?.lot?.assignments ?? []).filter((a) => a.scope === 'PASSIVE' || a.scope === 'LES_DEUX').map((a) => a.prestataireId);
      if (prestas.length) {
        const techs = await prisma.user.findMany({
          where: { role: 'TECHNICIEN', isActive: true, prestataireId: { in: prestas } },
          select: { id: true },
        });
        await Promise.all(techs.map((t) => notificationService.sendToUser(t.id, {
          title: siteEntier
            ? `🔴 ${racineFull.site.nom} hors service`
            : `🟠 ${racineFull.site.nom} - coupure ${perimetre}`,
          body: `Incident ${incident.reference ?? ''} - intervention terrain requise.`,
          data: { incidentId: incident.id, type: 'incident' },
        })));
      }
    } catch (e) { logger.warn('[coupures] push technicien (terrain) échoué:', e); }
  }
  return { ...incident, reutilise: !cree };
}

/**
 * FIN DU MODE OBSERVATION — armement automatique des détections MÛRES :
 * toute racine OSS SITE encore ouverte après le délai anti-rebond
 * (oss.armementDelaiMin, 10 min par défaut, 0 = désactivé) est armée sans
 * attendre le NOC : adoptée (elle entre au rapport officiel, héritées
 * comprises) + terrain déclenché (incident, SMS passifs, push). Le NOC garde
 * la QUALIFICATION (alarme, classement) via l'onglet « à qualifier ».
 * Appelé à la fin de chaque passage du collecteur.
 */
export async function armerDetectionsMures(): Promise<number> {
  // DÉSACTIVÉ par défaut (décision exploitant : l'adoption reste au NOC).
  // Le mécanisme demeure prêt : régler oss.armementDelaiMin > 0 pour l'armer.
  const delaiMin = getNum('oss.armementDelaiMin', 0);
  if (delaiMin <= 0) return 0;
  const limite = new Date(Date.now() - delaiMin * 60_000);
  const mures = await prisma.coupureReseau.findMany({
    where: {
      source: 'OSS', origine: 'LOCALE', technologie: 'SITE',
      dateFin: null, priseEnChargePar: null, incidentId: null,
      dateDebut: { lte: limite },
    },
    select: { id: true },
  });
  let armees = 0;
  for (const c of mures) {
    try {
      const quand = new Date();
      // Adoption automatique : la racine ET ses héritées ouvertes entrent au
      // rapport NOC — même estampille que la prise en charge manuelle.
      await prisma.coupureReseau.updateMany({
        where: { OR: [{ id: c.id }, { coupureOrigineId: c.id, dateFin: null }], priseEnChargePar: null },
        data: { priseEnChargePar: 'AUTO-OSS', priseEnChargeLe: quand },
      });
      await declencherTerrainRacine(c.id, { nom: 'AUTO-OSS', declarePar: null });
      armees++;
    } catch (e) {
      logger.warn('[coupures] armement automatique échoué pour', c.id, e);
    }
  }
  if (armees) emettreCoupuresChangees({ action: 'armement' });
  return armees;
}

/** Filtres communs liste/export (période, statut, techno, alarme, recherche) + périmètre. */
async function whereCoupures(req: Request): Promise<Record<string, unknown>> {
  const { site_id, technologie, technologies, type_alarme, statut, date_debut, date_fin, search, source, origine, a_qualifier, zone_id } =
    req.query as Record<string, string>;
  const where: Record<string, unknown> = {};
  if (site_id) where.siteId = site_id;
  // `contains` et non l'égalité : une coupure requalifiée multi porte une
  // valeur combinée (« 2G/4G ») qui doit sortir avec le filtre 2G comme 4G.
  if (technologie) where.technologie = { contains: technologie };
  if (type_alarme) where.typeAlarme = type_alarme;
  // Source LOGIQUE (pas la colonne brute) : le rapport NOC (MANUEL) inclut
  // les AUTO ADOPTÉES — c'est lui qui est envoyé et qui fonde la dispo ;
  // l'onglet AUTO ne montre que le sas des détections non prises en charge.
  // (La colonne source en base reste OSS : la clôture auto continue d'agir.)
  if (source === 'OSS') { where.source = 'OSS'; where.priseEnChargePar = null; }
  // LOCALE = racines seulement (les héritées de l'aval noient la liste) ;
  // HERITEE = l'inverse. Absent = tout.
  if (origine) where.origine = origine;
  // Conditions à OR internes cumulables : chacune pousse dans AND pour ne pas
  // s'écraser mutuellement (a_qualifier + période utilisent tous deux un OR).
  const et: Record<string, unknown>[] = [];
  // Filtre MULTI-technologies (pastilles de la page) : OU de contains — cocher
  // 2G sort les lignes « 2G » comme « 2G/4G ». Dans et[] pour ne pas écraser
  // les autres OR.
  if (technologies) {
    const liste = technologies.split(',').map((t) => t.trim().toUpperCase())
      .filter((t) => ['SITE', '2G', '3G', '4G', '5G'].includes(t));
    if (liste.length) et.push({ OR: liste.map((t) => ({ technologie: { contains: t } })) });
  }
  // « À qualifier » : type d'alarme ou classement actif/passif manquant —
  // typiquement les détections AUTO OSS, dont les rapports ont besoin.
  // « À qualifier » = il manque AU MOINS UN des renseignements du rapport :
  // alarme, classement actif/passif, cause ou actions. Racines seulement
  // (une héritée hérite de la qualification de sa racine à l'affichage).
  if (a_qualifier === '1') et.push({
    origine: 'LOCALE',
    OR: [{ typeAlarme: null }, { causeCategorie: null }, { cause: null }, { actions: null }],
  });
  if (source === 'MANUEL') et.push({ OR: [{ source: 'MANUEL' }, { priseEnChargePar: { not: null } }] });
  if (statut === 'EN_COURS') where.dateFin = null;
  if (statut === 'TERMINEE') where.dateFin = { not: null };
  if (date_debut || date_fin) {
    // Période = CHEVAUCHEMENT, pas « commencée dans la période » : une coupure
    // ancienne encore EN COURS (ou rétablie pendant la période) doit sortir
    // dans la vue et les exports. Filtrer sur le seul début les faisait
    // disparaître dès que la période ne contenait plus leur premier jour.
    // Une date « au » sans heure (YYYY-MM-DD) couvre la journée ENTIÈRE.
    const du = date_debut ? new Date(date_debut) : null;
    const au = date_fin ? new Date(date_fin.length === 10 ? `${date_fin}T23:59:59` : date_fin) : null;
    if (au) where.dateDebut = { lte: au };
    if (du) et.push({ OR: [{ dateFin: null }, { dateFin: { gte: du } }] });
  }
  const perimetre = await sitePerimetre(req.user!.id);
  // Sas AUTO invisible aux prestataires : un utilisateur rattaché à un
  // prestataire ne voit que ce qui fonde ses rapports — manuelles + AUTO
  // ADOPTÉES. La matière brute non qualifiée (rebonds, faux positifs) reste
  // interne au NOC, comme les notifications qui ne partent qu'à l'adoption.
  if (isRestreint(perimetre)) {
    et.push({ OR: [{ source: { not: 'OSS' } }, { priseEnChargePar: { not: null } }] });
  }
  if (et.length) where.AND = et;
  if (search || isRestreint(perimetre) || zone_id) {
    where.site = {
      ...(isRestreint(perimetre) ? perimetre : {}),
      ...(search ? { nom: { contains: search, mode: 'insensitive' } } : {}),
      ...filtreZone(zone_id),
    };
  }
  return where;
}

// Tri délégué par les en-têtes du tableau : liste BLANCHE clé → orderBy Prisma
// (le tri local du navigateur ne réordonnait que la page affichée). `site` et
// `region` trient sur la relation ; le reste sur les colonnes brutes.
const TRIS_COUPURES: Record<string, (sens: 'asc' | 'desc') => Record<string, unknown>> = {
  site: (s) => ({ site: { nom: s } }),
  region: (s) => ({ site: { region: s } }),
  technologie: (s) => ({ technologie: s }),
  dateDebut: (s) => ({ dateDebut: s }),
  dateFin: (s) => ({ dateFin: s }),
  downtimeMinutes: (s) => ({ downtimeMinutes: s }),
  typeAlarme: (s) => ({ typeAlarme: s }),
  cause: (s) => ({ cause: s }),
  frequence: (s) => ({ frequence: s }),
  secteur: (s) => ({ secteur: s }),
  causeCategorie: (s) => ({ causeCategorie: s }),
  actions: (s) => ({ actions: s }),
  technicienContacte: (s) => ({ technicienContacte: s }),
  intervenants: (s) => ({ intervenants: s }),
  observations: (s) => ({ observations: s }),
  source: (s) => ({ source: s }),
};

export async function getCoupures(req: Request, res: Response, next: NextFunction) {
  try {
    const { page = '1', limit = '20' } = req.query as Record<string, string>;
    const where = await whereCoupures(req);
    const triExplicite = triListe(req.query, TRIS_COUPURES, { dateDebut: 'desc' });
    const { data, meta } = await paginate(
      prisma.coupureReseau,
      {
        where,
        // Tri d'en-tête s'il est demandé (départage stable par début). Sinon,
        // en cours : tri COMPOSITE — les sites entiers d'abord (l'ordre
        // alphabétique inverse donne SITE > 5G > … > 2G, du plus large au
        // plus étroit), puis les plus ANCIENNES en tête dans chaque groupe.
        // Sinon : chronologie inverse classique.
        orderBy: triExplicite ?? (req.query.statut === 'EN_COURS'
          ? [{ technologie: 'desc' as const }, { dateDebut: 'asc' as const }]
          : { dateDebut: 'desc' as const }),
        include: {
          site: { select: { nom: true, region: true } },
          coupureOrigine: { select: { id: true, site: { select: { nom: true } } } },
          incident: { select: { id: true, reference: true, statut: true } },
          _count: { select: { heritees: true } },
          // Aval hérité embarqué : la page l'affiche en sous-lignes sous la
          // racine (et en infobulle du badge « N impacté(s) »).
          heritees: {
            select: {
              id: true, siteId: true, technologie: true, frequence: true, secteur: true,
              dateDebut: true, dateFin: true, downtimeMinutes: true,
              cause: true, actions: true, typeAlarme: true, technicienContacte: true,
              intervenants: true, observations: true, origine: true, source: true,
              causeCategorie: true, priseEnChargePar: true,
              incident: { select: { id: true, reference: true, statut: true } },
              site: { select: { nom: true, region: true } },
            },
            orderBy: { dateDebut: 'asc' },
          },
        },
      },
      { page: parseInt(page), limit: parseInt(limit) }
    );
    res.json({ success: true, data, meta });
  } catch (err) { next(err); }
}

/** Création manuelle — plusieurs technologies = UNE ligne combinée (« 2G/4G »). */
export async function createCoupure(req: Request, res: Response, next: NextFunction) {
  try {
    const b = req.body as Record<string, unknown>;
    const siteId = String(b.siteId ?? '');
    if (!siteId) throw new AppError('Site obligatoire', 400);
    await assertSiteInPerimetre(req.user!.id, siteId);

    // Même normalisation que la requalification (updateCoupure) : casse
    // tolérée (« 2g » accepté), doublons écrasés, et « SITE » exclusif — les
    // deux chemins d'écriture doivent partager exactement la même sémantique.
    const technologies: string[] = [...new Set(
      (Array.isArray(b.technologies) && b.technologies.length
        ? (b.technologies as unknown[])
        : [b.technologie ?? 'SITE']).map((t) => String(t).toUpperCase()),
    )];
    if (technologies.some((t) => !TECHNOLOGIES.includes(t as never))) {
      throw new AppError('Technologie invalide (2G, 3G, 4G, 5G ou SITE)', 400);
    }
    if (technologies.includes('SITE') && technologies.length > 1) {
      throw new AppError('« Site entier » couvre déjà toutes les technologies', 400);
    }
    // MÊME MOTIF que la qualification : plusieurs pastilles → UNE ligne à
    // valeur combinée en ordre canonique (« 2G/4G »). SITE explicite ou les
    // quatre technos cochées = site entier.
    const siteEntier = technologies.includes('SITE')
      || ['2G', '3G', '4G', '5G'].every((t) => technologies.includes(t));
    const technoValeur = siteEntier
      ? 'SITE'
      : ['2G', '3G', '4G', '5G'].filter((t) => technologies.includes(t)).join('/');
    const dateDebut = b.dateDebut ? new Date(String(b.dateDebut)) : null;
    if (!dateDebut || Number.isNaN(dateDebut.getTime())) throw new AppError('Date de début invalide', 400);

    const avertissementsPreCreation: string[] = [];
    // UN site = UNE coupure SITE ouverte, quelle que soit la source. Deux
    // lignes ouvertes pour la même panne (OSS + saisie NOC à des heures
    // différentes) faisaient compter le site deux fois dans les héritées.
    if (siteEntier) {
      const deja = await prisma.coupureReseau.findFirst({
        where: { siteId, technologie: 'SITE', dateFin: null },
        select: { id: true, source: true, dateDebut: true },
      });
      if (deja) {
        // L'id est renvoyé en details : le formulaire propose d'OUVRIR la
        // coupure existante au lieu de laisser le NOC sur un cul-de-sac.
        throw new AppError(
          `Une coupure site entier est déjà EN COURS sur ce site (${deja.source === 'OSS' ? 'détection AUTO' : 'saisie manuelle'} du ${deja.dateDebut.toLocaleString('fr-FR', { timeZone: 'Africa/Lome' })}) - complétez ou clôturez-la plutôt que d'en créer une seconde.`,
          422,
          { coupureExistanteId: deja.id }
        );
      }
      // Des PARTIELLES encore ouvertes sous un SITE entier : parfois légitime
      // (panne 2G au long cours + chute totale), mais si elles couvrent le
      // même événement le downtime sera compté deux fois - on AVERTIT sans
      // bloquer, la clôture des partielles reste un geste NOC.
      const partiellesOuvertes = await prisma.coupureReseau.findMany({
        where: { siteId, dateFin: null, technologie: { not: 'SITE' } },
        select: { technologie: true, frequence: true, secteur: true },
      });
      if (partiellesOuvertes.length) {
        const libs = partiellesOuvertes.map((c) => [c.technologie, c.frequence, c.secteur].filter(Boolean).join(' ')).join(', ');
        avertissementsPreCreation.push(
          `${partiellesOuvertes.length} coupure(s) partielle(s) encore EN COURS sur ce site (${libs}) : si le site entier est tombé, clôturez-les pour ne pas compter le même downtime deux fois.`
        );
      }
    } else {
      // Coupure PARTIELLE : même règle, techno par techno. Deux lignes
      // OUVERTES pour la même technologie à fréquence égale doublaient le SMS
      // actif et les lignes du rapport NOC ; une coupure SITE ouverte couvre
      // déjà toutes les technologies. La même techno sur une AUTRE fréquence
      // (L800 vs U900) reste une panne distincte, donc autorisée - et il en va
      // de MÊME pour un AUTRE secteur (S1 coupé n'empêche pas de saisir S2).
      // Une ligne SANS secteur couvre toute la couche : elle reste bloquante.
      const freq = b.frequence ? String(b.frequence).slice(0, 30) : null;
      const sect = b.secteur ? String(b.secteur).slice(0, 20) : null;
      const ouvertes = await prisma.coupureReseau.findMany({
        where: { siteId, dateFin: null },
        select: { id: true, technologie: true, frequence: true, secteur: true, dateDebut: true, source: true },
      });
      const deja = ligneOuvranteRecouvrante(ouvertes, technologies, freq, sect);
      if (deja) {
        const quoi = deja.technologie === 'SITE'
          ? 'site entier (toutes technologies)'
          : [deja.technologie, deja.frequence, deja.secteur].filter(Boolean).join(' ');
        throw new AppError(
          `Une coupure ${quoi} est déjà EN COURS sur ce site (${deja.source === 'OSS' ? 'détection AUTO' : 'saisie manuelle'} du ${deja.dateDebut.toLocaleString('fr-FR', { timeZone: 'Africa/Lome' })}) - complétez ou clôturez-la plutôt que d'en créer une seconde.`,
          422,
          { coupureExistanteId: deja.id }
        );
      }
    }

    const champs = {
      siteId,
      frequence: b.frequence ? String(b.frequence).slice(0, 30) : null,
      secteur: b.secteur ? String(b.secteur).slice(0, 20) : null,
      dateDebut,
      heureContact: b.heureContact ? new Date(String(b.heureContact)) : null,
      technicienContacte: b.technicienContacte ? String(b.technicienContacte).slice(0, 100) : null,
      cause: b.cause ? String(b.cause).slice(0, 300) : null,
      typeAlarme: b.typeAlarme ? String(b.typeAlarme).slice(0, 10).toUpperCase() : null,
      observations: b.observations ? String(b.observations) : null,
    };
    const rows = [await prisma.coupureReseau.create({ data: { ...champs, technologie: technoValeur } })];

    // Propagation à l'AVAL de transmission : les descendants perdent leur lien
    // → une coupure SITE entier « héritée » par site aval, liée à la racine.
    // UNIQUEMENT si le site entier est tombé : une coupure partielle (une techno
    // down, site alimenté) laisse la transmission en service — propager créerait
    // des héritées fictives sur tout l'aval (règle vérifiée ici, pas seulement
    // dans le formulaire web).
    let sitesImpactes = 0;
    const avertissements: string[] = [...avertissementsPreCreation];
    if (b.propagerAval === true && siteEntier) {
      const aval = await descendantsTransmission(siteId);
      if (aval.length) {
        const racineId = rows[0].id;
        // UN site = UNE coupure SITE ouverte : l'aval déjà couvert (souvent la
        // détection AUTO, horodatée différemment) est RATTACHÉ à la racine au
        // lieu de recevoir une seconde ligne - le double comptage venait d'ici
        // aussi. Ne sont créées que les héritées des sites non couverts.
        const dejaOuvertes = await prisma.coupureReseau.findMany({
          where: { siteId: { in: aval.map((s) => s.id) }, technologie: 'SITE', dateFin: null },
          select: { id: true, siteId: true, origine: true, incidentId: true, dateDebut: true, site: { select: { nom: true } } },
        });
        const couverts = new Set(dejaOuvertes.map((c) => c.siteId));
        // CHRONOLOGIE : une héritée ne peut pas commencer AVANT sa racine — un
        // aval tombé plus tôt est tombé pour son propre compte (autre panne),
        // ou la racine est datée trop tard. On ne rattache que ce qui suit le
        // début déclaré (2 min de tolérance d'horloge OSS/saisie) ; le reste
        // est laissé tel quel et SIGNALÉ au NOC, qui corrige la date de la
        // racine ou traite ces coupures séparément.
        const TOLERANCE_CHRONO_MS = 2 * 60_000;
        const candidates = dejaOuvertes.filter((c) => c.origine === 'LOCALE' && !c.incidentId);
        const anterieures = candidates.filter((c) => c.dateDebut.getTime() < dateDebut.getTime() - TOLERANCE_CHRONO_MS);
        const aRattacher = candidates.filter((c) => !anterieures.includes(c));
        if (anterieures.length) {
          avertissements.push(
            `${anterieures.length} détection(s) aval NON rattachée(s) car antérieure(s) au début déclaré (${anterieures
              .map((c) => `${c.site.nom} dès ${c.dateDebut.toLocaleString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lome' })}`)
              .join(', ')}). Si la racine est bien la cause, corrigez son début pour qu'il précède ces détections ; sinon traitez-les comme des pannes distinctes.`
          );
        }
        // Aval déjà pris en charge AVEC incident terrain : jamais rattaché
        // d'office (le terrain travaille sur cette ligne). Mais le silence
        // laissait le NOC croire l'événement unifié — on lui dit quoi faire.
        const avecIncident = dejaOuvertes.filter((c) => c.origine === 'LOCALE' && c.incidentId);
        if (avecIncident.length) {
          avertissements.push(
            `${avecIncident.length} coupure(s) aval déjà en traitement terrain (${avecIncident
              .map((c) => c.site.nom)
              .join(', ')}) - non rattachée(s) à cette racine. Pour unifier l'événement : clôturez ou supprimez l'incident de la coupure aval, annulez sa prise en charge, puis rattachez-la en reprenant la prise en charge depuis la racine.`
          );
        }
        if (aRattacher.length) {
          // ESTAMPILLE comprise : la déclaration manuelle de la racine EST la
          // validation humaine de l'événement. Sans elle, une détection AUTO
          // rattachée ici restait « non prise en charge » et l'indisponibilité
          // du site aval disparaissait du rapport officiel (règle « OSS comptée
          // seulement si adoptée »). En deux temps : une adoption DÉJÀ posée
          // (prise en charge antérieure sans incident) n'est jamais écrasée —
          // la trace de qui a validé quoi en premier reste vraie.
          const moi = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { nom: true, prenom: true } });
          const nomNoc = [moi?.prenom, moi?.nom].filter(Boolean).join(' ') || 'NOC';
          const ids = aRattacher.map((c) => c.id);
          await prisma.coupureReseau.updateMany({
            where: { id: { in: ids }, priseEnChargePar: null },
            data: { origine: 'HERITEE', coupureOrigineId: racineId, priseEnChargePar: nomNoc, priseEnChargeLe: new Date() },
          });
          await prisma.coupureReseau.updateMany({
            where: { id: { in: ids }, priseEnChargePar: { not: null } },
            data: { origine: 'HERITEE', coupureOrigineId: racineId },
          });
        }
        // Même règle qu'à la prise en charge : on ne crée que pour les sites
        // AVEUGLES — un aval visible encore debout (batteries) se rattachera
        // de lui-même à sa chute réelle, à la bonne heure.
        const nodeIdParSite = new Map(
          (await prisma.site.findMany({ where: { id: { in: aval.map((s) => s.id) } }, select: { id: true, nodeId: true } }))
            .map((s) => [s.id, s.nodeId])
        );
        const aCreer = aval.filter((s) => !couverts.has(s.id) && !nodeIdParSite.get(s.id)?.trim());
        if (aCreer.length) {
          await prisma.coupureReseau.createMany({
            data: aCreer.map((s) => ({
              siteId: s.id,
              technologie: 'SITE',
              dateDebut,
              // Pas de copie figée de la cause : l'héritée HÉRITE en direct de
              // sa racine à l'affichage et à l'export (« Coupure du site amont
              // X : … ») — une correction ultérieure de la racine suit partout,
              // alors qu'une copie créée ici restait sourde.
              typeAlarme: champs.typeAlarme,
              origine: 'HERITEE',
              coupureOrigineId: racineId,
            })),
            skipDuplicates: true,
          });
        }
        sitesImpactes = aval.length;
      }
    }

    // Incident terrain automatique (groupé par site) + dispatch SMS prestataire,
    // uniquement pour une coupure encore EN COURS (pas la saisie d'historique).
    const incidentsCrees = await rattacherIncidentsCoupures(req.user!.id, [siteId]);

    await auditLog(req.user!.id, 'CREATE', 'coupure_reseau', rows[0].id, { siteId, technologies, sitesImpactes, incidentsCrees }, req);
    emettreCoupuresChangees({ action: 'creation', siteId });
    res.status(201).json({ success: true, data: { coupures: rows, sitesImpactes, incidentsCrees, avertissements } });
  } catch (err) { next(err); }
}


/** Ligne ouverte recouvrant le périmètre demandé (techno/fréquence/secteur).
 *  Règles : SITE couvre tout ; même techno + même fréquence + (secteurs égaux
 *  OU l'un des deux absent = toute la couche) = recouvrement. Utilisé à la
 *  CRÉATION et à la REQUALIFICATION - sinon l'édition recréait les doublons
 *  que la création refuse. */
function ligneOuvranteRecouvrante<T extends { technologie: string; frequence: string | null; secteur: string | null }>(
  ouvertes: T[], technologies: string[], freq: string | null, sect: string | null
): T | undefined {
  // Fréquence et secteur sont du texte LIBRE : la comparaison ignore casse et
  // espaces (« s1 » = « S1 », « l 800 » = « L800 ») - sinon une variante de
  // frappe recréait le doublon que la garde existe pour empêcher.
  const cle = (v: string | null) => (v == null ? null : v.toUpperCase().replace(/\s+/g, '') || null);
  const freqCle = cle(freq);
  const sectCle = cle(sect);
  if (technologies.includes('SITE')) return ouvertes.find((c) => c.technologie === 'SITE');
  return ouvertes.find((c) =>
    c.technologie === 'SITE'
      ? true
      : cle(c.frequence) === freqCle
        && c.technologie.split('/').some((t) => technologies.includes(t))
        && (c.secteur == null || sectCle == null || cle(c.secteur) === sectCle)
  );
}

/** Mise à jour / clôture : dateFin renseignée → downtime calculé automatiquement. */
export async function updateCoupure(req: Request, res: Response, next: NextFunction) {
  try {
    const existing = await prisma.coupureReseau.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError('Coupure introuvable', 404);
    await assertSiteInPerimetre(req.user!.id, existing.siteId);

    const b = req.body as Record<string, unknown>;
    const data: Record<string, unknown> = {};
    for (const k of ['frequence', 'secteur', 'technicienContacte', 'intervenants', 'cause', 'actions', 'typeAlarme', 'nocEngineer', 'observations'] as const) {
      if (k in b) data[k] = b[k] == null || b[k] === '' ? null : String(b[k]);
    }
    if (typeof data.typeAlarme === 'string') data.typeAlarme = data.typeAlarme.slice(0, 10).toUpperCase();
    // Classement de l'indisponibilité (corrigeable par le NOC) : ACTIF ou PASSIF.
    if ('causeCategorie' in b) {
      const cc = b.causeCategorie == null || b.causeCategorie === '' ? null : String(b.causeCategorie).toUpperCase();
      if (cc != null && !['ACTIF', 'PASSIF'].includes(cc)) throw new AppError('Catégorie de cause invalide (actif ou passif).', 400);
      data.causeCategorie = cc;
    }
    const NOMS_CHAMPS: Record<string, string> = { heureContact: 'Heure de contact', dateArriveeSite: 'Date d\'arrivée sur site', dateFin: 'Date de rétablissement' };
    for (const k of ['heureContact', 'dateArriveeSite', 'dateFin'] as const) {
      if (k in b) {
        const d = b[k] ? new Date(String(b[k])) : null;
        if (d && Number.isNaN(d.getTime())) throw new AppError(`${NOMS_CHAMPS[k]} invalide.`, 400);
        data[k] = d;
      }
    }
    // Correction du DÉBUT (saisie erronée) : autorisée aux mêmes rôles que
    // l'édition — l'ancienne valeur part dans le journal d'audit. Obligatoire,
    // pas de mise à null : une coupure a toujours un début.
    if ('dateDebut' in b && b.dateDebut) {
      const debut = new Date(String(b.dateDebut));
      if (Number.isNaN(debut.getTime())) throw new AppError('Date de début invalide.', 400);
      if (debut > new Date()) throw new AppError('Le début ne peut pas être dans le futur', 400);
      data.dateDebut = debut;
    }
    // Site : corrigeable par l'ADMIN uniquement (une erreur de cible change
    // l'imputation — la correction reste possible sans supprimer).
    if (req.user!.role === 'ADMIN' && 'siteId' in b && b.siteId) {
      const cible = await prisma.site.findUnique({ where: { id: String(b.siteId) }, select: { id: true } });
      if (!cible) throw new AppError('Site cible introuvable', 404);
      data.siteId = cible.id;
    }
    // Technologie : QUALIFIABLE par le NOC (mêmes rôles que l'édition). Cas
    // réel : l'OSS ne voit que l'eNodeB et classe « SITE » — quand seules la
    // 3G/4G sont réellement tombées, le NOC requalifie. PLUSIEURS pastilles →
    // UNE seule ligne à valeur combinée en ordre canonique (« 2G/4G ») — le
    // format du rapport NOC ; les filtres passent en `contains` et la dispo
    // fait déjà l'union par site, donc rien n'est compté double.
    const technosDemandees = Array.isArray(b.technologies) && b.technologies.length
      ? (b.technologies as unknown[]).map((t) => String(t).toUpperCase())
      : ('technologie' in b && b.technologie ? [String(b.technologie).toUpperCase()] : null);
    if (technosDemandees) {
      const uniques = [...new Set(technosDemandees)];
      if (uniques.some((t) => !['SITE', '2G', '3G', '4G', '5G'].includes(t))) {
        throw new AppError('Technologie invalide (2G, 3G, 4G, 5G ou site entier).', 400);
      }
      if (uniques.includes('SITE') && uniques.length > 1) {
        throw new AppError('« Site entier » couvre déjà toutes les technologies', 400);
      }
      const valeur = uniques.includes('SITE')
        ? 'SITE'
        : ['2G', '3G', '4G', '5G'].filter((t) => uniques.includes(t)).join('/');
      if (valeur !== existing.technologie) data.technologie = valeur;
    }
    // Re-contrôle de recouvrement : une requalification (techno, fréquence,
    // secteur, site) d'une ligne encore OUVERTE ne doit pas recréer le doublon
    // que la création refuse (S2 renommé S1, secteur effacé = toute la couche…).
    const resteOuverte = 'dateFin' in data ? data.dateFin == null : existing.dateFin == null;
    const perimetreChange = 'technologie' in data || 'frequence' in data || 'secteur' in data || 'siteId' in data;
    if (resteOuverte && perimetreChange) {
      const technoFinale = (data.technologie as string | undefined) ?? existing.technologie;
      const freqFinale = ('frequence' in data ? data.frequence : existing.frequence) as string | null;
      const sectFinale = ('secteur' in data ? data.secteur : existing.secteur) as string | null;
      const siteFinal = (data.siteId as string | undefined) ?? existing.siteId;
      const autresOuvertes = await prisma.coupureReseau.findMany({
        where: { siteId: siteFinal, dateFin: null, id: { not: existing.id } },
        select: { id: true, technologie: true, frequence: true, secteur: true, dateDebut: true, source: true },
      });
      const deja = ligneOuvranteRecouvrante(autresOuvertes, technoFinale === 'SITE' ? ['SITE'] : technoFinale.split('/'), freqFinale, sectFinale);
      if (deja) {
        const quoi = deja.technologie === 'SITE' ? 'site entier (toutes technologies)' : [deja.technologie, deja.frequence, deja.secteur].filter(Boolean).join(' ');
        throw new AppError(
          `Cette requalification recouvrirait la coupure ${quoi} déjà EN COURS sur ce site (${deja.source === 'OSS' ? 'détection AUTO' : 'saisie manuelle'} du ${deja.dateDebut.toLocaleString('fr-FR', { timeZone: 'Africa/Lome' })}) - complétez ou clôturez l'une des deux.`,
          422,
          { coupureExistanteId: deja.id }
        );
      }
    }

    // Clôture (ou ré-ouverture) → downtime recalculé, jamais saisi à la main.
    // Les saisies web sont à la MINUTE alors que le début stocké garde les
    // secondes : « début 09:09:32, fin saisie 09:09 » était refusé à tort.
    // Comparaison à la minute ; une fin dans la même minute que le début est
    // calée dessus (downtime 0).
    const laMinute = (d: Date) => Math.floor(d.getTime() / 60_000);
    const debutEffectif = (data.dateDebut as Date | undefined) ?? existing.dateDebut;
    if ('dateFin' in data) {
      let fin = data.dateFin as Date | null;
      if (fin && fin < debutEffectif) {
        if (laMinute(fin) < laMinute(debutEffectif)) throw new AppError('La fin ne peut pas précéder le début', 400);
        fin = debutEffectif;
        data.dateFin = fin;
      }
      data.downtimeMinutes = fin ? minutesEntre(debutEffectif, fin) : null;
    } else if (data.dateDebut instanceof Date && existing.dateFin) {
      // Début corrigé sur une coupure déjà rétablie : le downtime suit.
      if (existing.dateFin < data.dateDebut) {
        if (laMinute(existing.dateFin) < laMinute(data.dateDebut)) throw new AppError('Le début ne peut pas dépasser la fin existante', 400);
        data.dateDebut = existing.dateFin;
      }
      data.downtimeMinutes = minutesEntre(data.dateDebut as Date, existing.dateFin);
    }
    // MISE À JOUR À BLANC : le formulaire renvoie TOUS ses champs, même
    // intouchés. Sans ce tri, rouvrir puis fermer un modal écrivait une ligne
    // d'audit « modification » qui n'en était pas — l'historique des actions se
    // remplissait de bruit au point de noyer les vraies corrections. On ne
    // garde donc que ce qui DIFFÈRE réellement de l'enregistrement en base.
    const inchange = (cle: string, val: unknown): boolean => {
      const avant = (existing as unknown as Record<string, unknown>)[cle];
      if (val instanceof Date && avant instanceof Date) return val.getTime() === avant.getTime();
      if (val instanceof Date || avant instanceof Date) return false;
      // Un champ vidé arrive à null, une valeur absente est null en base :
      // '' et null décrivent le même « non renseigné ».
      const n = (v: unknown) => (v === '' || v === undefined ? null : v);
      return n(val) === n(avant);
    };
    for (const cle of Object.keys(data)) {
      if (inchange(cle, data[cle])) delete data[cle];
    }
    // `downtimeMinutes` est DÉRIVÉ des dates : s'il reste seul, c'est qu'aucune
    // date n'a bougé — il ne constitue pas une modification à lui tout seul.
    if (Object.keys(data).length === 1 && 'downtimeMinutes' in data) delete data.downtimeMinutes;
    const aucuneModification = Object.keys(data).length === 0;

    const updated = aucuneModification
      ? await prisma.coupureReseau.findUniqueOrThrow({ where: { id: existing.id } })
      : await prisma.coupureReseau.update({ where: { id: existing.id }, data });

    // ── REQUALIFICATION : réaligner l'incident déjà déclenché ───────────────
    // Cas réel : l'OSS classe « SITE » (il ne voit que l'eNodeB), le NOC prend
    // en charge - incident CRITIQUE, SMS et push partis - puis requalifie en
    // partielle. Sans ce réalignement, l'incident restait CRITIQUE avec une
    // description fausse : escalade manager toutes les 30 min, comptage dans
    // « incidents critiques », MTTR faussé. On ne supprime JAMAIS l'incident
    // (le terrain est déjà en route) et on ne renotifie pas les contacts :
    // on corrige la sévérité, le libellé, et on prévient le technicien assigné.
    let incidentRealigne: string | null = null;
    if ('technologie' in data && typeof data.technologie === 'string' && existing.incidentId) {
      const avantEntier = existing.technologie === 'SITE';
      const apresEntier = data.technologie === 'SITE';
      if (avantEntier !== apresEntier) {
        const inc = await prisma.incident.findUnique({
          where: { id: existing.incidentId },
          select: { id: true, statut: true, severite: true, technicienId: true, reference: true },
        });
        // Un incident déjà résolu/clos garde son histoire telle quelle.
        if (inc && ['OUVERT', 'EN_COURS'].includes(inc.statut)) {
          const [siteInc, moiInc] = await Promise.all([
            prisma.site.findUnique({ where: { id: existing.siteId }, select: { nom: true } }),
            prisma.user.findUnique({ where: { id: req.user!.id }, select: { nom: true, prenom: true } }),
          ]);
          const nomSite = siteInc?.nom ?? 'Site';
          const nomAuteur = [moiInc?.prenom, moiInc?.nom].filter(Boolean).join(' ') || 'le NOC';
          const perimetreApres = apresEntier
            ? 'site entier'
            : [data.technologie, 'frequence' in data ? data.frequence : existing.frequence, 'secteur' in data ? data.secteur : existing.secteur]
                .filter(Boolean).join(' ');
          await prisma.incident.update({
            where: { id: inc.id },
            data: {
              severite: apresEntier ? 'CRITIQUE' : 'MAJEUR',
              // Le TYPE suit aussi : un incident requalifié qui reste
              // « COUPURE_TOTALE » ment dans les statistiques par type.
              type: apresEntier ? 'COUPURE_TOTALE' : 'ALARME',
              description: apresEntier
                ? `Site entier hors service - requalifié depuis « ${existing.technologie} » par ${nomAuteur}.`
                : `Coupure ${perimetreApres} (site alimenté) - requalifiée depuis « site entier » par ${nomAuteur}.`,
            },
          });
          incidentRealigne = inc.id;
          await auditLog(req.user!.id, 'UPDATE', 'incidents', inc.id, {
            action: 'realignement_requalification',
            de: existing.technologie, vers: data.technologie,
            severite: apresEntier ? 'CRITIQUE' : 'MAJEUR',
          }, req);
          // Le technicien en route doit savoir que le périmètre a changé.
          if (inc.technicienId) {
            void notificationService.sendToUser(inc.technicienId, {
              type: 'INCIDENT',
              title: `Incident ${inc.reference ?? ''} requalifié`,
              body: apresEntier
                ? `${nomSite} : la panne est finalement un SITE ENTIER hors service.`
                : `${nomSite} : seule la coupure ${perimetreApres} est confirmée (le site est alimenté).`,
              data: { incidentId: inc.id, type: 'incident' },
            }).catch(() => undefined);
          }
        }
      }
    }
    // Aggravation partielle → SITE sur une coupure PRISE EN CHARGE sans
    // incident : c'est exactement le cas qui déclenche le terrain à la prise en
    // charge - on l'applique ici aussi plutôt que d'attendre un second geste.
    if ('technologie' in data && data.technologie === 'SITE' && !existing.incidentId
        && existing.priseEnChargePar && !existing.dateFin && !('dateFin' in data && data.dateFin)) {
      const moiAgg = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { nom: true, prenom: true } });
      const nomAgg = [moiAgg?.prenom, moiAgg?.nom].filter(Boolean).join(' ') || 'NOC';
      const info = await declencherTerrainRacine(existing.id, {
        nom: nomAgg,
        declarePar: req.user!.id,
        motif: `Site entier hors service - requalifié depuis « ${existing.technologie} » par ${nomAgg}.`,
      });
      if (info) incidentRealigne = info.id;
    }


    // Clôture en cascade : rétablir la racine rétablit les coupures héritées
    // encore ouvertes (même heure de fin, downtime calculé pour chacune).
    let hériteesCloturees = 0;
    if (data.dateFin instanceof Date && b.cloturerHeritees !== false) {
      const fin = data.dateFin;
      hériteesCloturees = await prisma.$transaction((tx) =>
        cloturerHeriteesRecursif(tx, [existing.id], fin, (data.actions as string | null) ?? null)
      );
    }

    // Héritées RESTÉES ouvertes alors que leur racine se clôture — le NOC a
    // fermé la racine seule (cloturerHeritees: false) parce que cet aval, lui,
    // est toujours coupé. Elles ont donc leur propre cause : elles deviennent
    // racines, sinon elles gardaient l'étiquette « entraînée par l'amont » et
    // disparaissaient des compteurs du NOC, qui ne comptent que les racines.
    // Appel inconditionnel : si la cascade les a toutes fermées, il n'y a rien
    // à promouvoir (elles portent une dateFin).
    let heriteesPromues = 0;
    if (data.dateFin instanceof Date) {
      const siteRacine = await prisma.site.findUnique({ where: { id: existing.siteId }, select: { nom: true } });
      const heure = data.dateFin.toLocaleString('fr-FR', { timeZone: 'Africa/Lome', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
      heriteesPromues = await promouvoirHeriteesOrphelines(
        prisma, existing.id,
        `[RECLASSÉE] L'amont ${siteRacine?.nom ?? 'amont'} est rétabli le ${heure} ; ce site est resté coupé : cause locale à qualifier.`,
      );
    }

    // Rebouclage : si plus aucune coupure ouverte ne porte l'incident lié,
    // celui-ci passe RESOLU (sinon escalade horaire et SMS de situation à vie).
    let incidentResolu = false;
    if (data.dateFin instanceof Date && existing.incidentId) {
      incidentResolu = await prisma.$transaction((tx) =>
        resoudreIncidentSiPlusDeCoupure(tx, existing.incidentId, data.dateFin as Date)
      );
      if (incidentResolu) void notifierResolutionAutomatique(existing.incidentId);
    }

    // Réouverture par le NOC (dateFin retirée) : si l'incident lié a été résolu
    // par le technicien, il est ROUVERT — le terrain doit repasser. Tracé + SMS.
    let incidentRouvert = false;
    if ('dateFin' in data && data.dateFin === null && existing.dateFin !== null && existing.incidentId) {
      const incident = await prisma.incident.findUnique({
        where: { id: existing.incidentId },
        select: { id: true, reference: true, statut: true, site: { select: { nom: true } } },
      });
      if (incident && (incident.statut === 'RESOLU' || incident.statut === 'CLOS')) {
        await prisma.incident.update({
          where: { id: incident.id },
          data: { statut: 'EN_COURS', dateResolution: null, dureeCoupureMinutes: null },
        });
        incidentRouvert = true;
        // Symétrie avec `cloturerHeriteesRecursif` : la clôture ferme TOUTE la
        // sous-arborescence (rang ≥ 2 compris) en propageant la même `dateFin`.
        // La réouverture doit descendre de la même façon — se limiter aux
        // enfants directs laissait les héritées de rang 2+ closes et perdait
        // leur indisponibilité aval du second épisode. On ne rouvre que celles
        // fermées PAR cette cascade (même `dateFin` que la racine), pour ne pas
        // ressusciter une héritée rétablie pour son propre compte.
        let niveauRouvert = [existing.id];
        for (let profondeur = 0; profondeur < 50 && niveauRouvert.length; profondeur++) {
          const enfants = await prisma.coupureReseau.findMany({
            where: { coupureOrigineId: { in: niveauRouvert }, dateFin: existing.dateFin },
            select: { id: true },
          });
          if (!enfants.length) break;
          const ids = enfants.map((e) => e.id);
          await prisma.coupureReseau.updateMany({
            where: { id: { in: ids } },
            data: { dateFin: null, downtimeMinutes: null },
          });
          niveauRouvert = ids;
        }
        await auditLog(req.user!.id, 'UPDATE', 'incidents', incident.id, { action: 'reouverture_noc', coupureId: existing.id }, req);
        await notifierIncidentCoupure(
          existing.siteId,
          rendreTemplate('sms.tpl.incidentRouvert', {
            site: incident.site.nom,
            reference: incident.reference ?? '',
            technicien: fragmentTechnicien(
              'technicienContacte' in data ? (data.technicienContacte as string | null) : existing.technicienContacte
            ),
          }),
          'INCIDENT_ROUVERT_NOC'
        );
      }
    }

    // Rien n'a changé : pas de trace. C'est tout l'intérêt du tri ci-dessus.
    if (aucuneModification) {
      return res.json({ success: true, data: { ...updated, hériteesCloturees: 0, heriteesPromues: 0, incidentRouvert: false, incidentResolu: false, incidentRealigne: false, aucuneModification: true } });
    }
    await auditLog(req.user!.id, 'UPDATE', 'coupure_reseau', existing.id, {
      // `data` ne contient plus que ce qui a RÉELLEMENT changé : l'historique
      // peut donc nommer les champs touchés au lieu d'un « Modification de la
      // fiche » opaque, sur lequel personne ne pouvait remonter.
      champs: Object.keys(data),
      cloture: 'dateFin' in data, hériteesCloturees, heriteesPromues, incidentRouvert, incidentResolu, incidentRealigne,
      // Corrections sensibles : l'ancienne valeur est consignée.
      ...(data.dateDebut instanceof Date ? { ancienDebut: existing.dateDebut, nouveauDebut: data.dateDebut } : {}),
      ...(data.siteId ? { ancienSiteId: existing.siteId, nouveauSiteId: data.siteId } : {}),
      ...(data.technologie ? { ancienneTechnologie: existing.technologie, nouvelleTechnologie: data.technologie } : {}),
    }, req);
    emettreCoupuresChangees({ action: 'maj', coupureId: existing.id });
    res.json({ success: true, data: { ...updated, hériteesCloturees, heriteesPromues, incidentRouvert, incidentResolu, incidentRealigne } });
  } catch (err) { next(err); }
}

export async function deleteCoupure(req: Request, res: Response, next: NextFunction) {
  try {
    const existante = await prisma.coupureReseau.findUnique({
      where: { id: req.params.id },
      select: { id: true, incidentId: true, source: true, siteId: true, dateDebut: true, origine: true, technologie: true },
    });
    if (!existante) throw new AppError('Coupure introuvable', 404);
    // Une détection AUTO encore pilotée par l'OSS (site entier) reflète l'état
    // du réseau : elle se clôture ou se dé-adopte, jamais ne se supprime — seul
    // l'ADMIN peut passer outre. Une fois REQUALIFIÉE en secteur ou en
    // fréquence, en revanche, la qualification est humaine et non plus celle de
    // l'OSS : elle se supprime comme une saisie manuelle, par ceux qui la
    // portent (NOC et manager, déjà seuls admis sur cette route avec l'ADMIN).
    const requalifiee = existante.source === 'OSS' && existante.technologie !== 'SITE';
    const autorise = req.user!.role === 'ADMIN' || existante.source === 'MANUEL' || requalifiee;
    if (!autorise) {
      throw new AppError('Seules les coupures saisies manuellement ou requalifiées peuvent être supprimées - une détection AUTO site entier se clôture ou se dé-adopte', 422);
    }
    // Cascade explicite sur toute la descendance héritée : la FK est en
    // SET NULL — sans ça les héritées resteraient ouvertes à vie, absentes des
    // listes (sous-lignes d'une racine disparue) mais comptées dans la dispo.
    // Et supprimer la DERNIÈRE coupure ouverte d'un incident doit le reboucler,
    // comme une clôture : sinon il reste OUVERT — escaladé et SMS à vie.
    let heriteesSupprimees = 0;
    const incidents = new Set<string>();
    if (existante.incidentId) incidents.add(existante.incidentId);
    await prisma.$transaction(async (tx) => {
      let niveau = [existante.id];
      const descendance: string[] = [];
      for (let profondeur = 0; profondeur < 50 && niveau.length; profondeur++) {
        const enfants = await tx.coupureReseau.findMany({
          where: { coupureOrigineId: { in: niveau } },
          select: { id: true, incidentId: true },
        });
        for (const e of enfants) { descendance.push(e.id); if (e.incidentId) incidents.add(e.incidentId); }
        niveau = enfants.map((e) => e.id);
      }
      if (descendance.length) {
        heriteesSupprimees = (await tx.coupureReseau.deleteMany({ where: { id: { in: descendance } } })).count;
      }
      await tx.coupureReseau.delete({ where: { id: existante.id } });
      for (const incId of incidents) await resoudreIncidentSiPlusDeCoupure(tx, incId, new Date());
    });
    await auditLog(req.user!.id, 'DELETE', 'coupure_reseau', existante.id, {
      motif: 'saisie_erronee', siteId: existante.siteId, dateDebut: existante.dateDebut,
      source: existante.source, heriteesSupprimees,
    }, req);
    emettreCoupuresChangees({ action: 'suppression' });
    res.json({ success: true, data: { heriteesSupprimees } });
  } catch (err) { next(err); }
}

// ── Import du rapport Excel de supervision NOC ──────────────────────────────

const norm = (s: unknown) =>
  String(s ?? '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Z0-9]/g, '');

/** Sérial Excel (jours depuis 1899-12-30) → Date JS. */
function depuisSerialExcel(serial: number): Date {
  return new Date(Date.UTC(1899, 11, 30) + Math.round(serial * 86_400_000));
}

/**
 * Combine colonnes date + heure du rapport (heure parfois texte « 08:00:00 »).
 * En lecture en flux, les cellules datées arrivent en NUMÉROS DE SÉRIE Excel
 * (le style de format n'est pas chargé) : new Date('45809') fabriquait
 * l'an 45809, refusé par Prisma. On convertit le sérial, et toute date hors
 * d'une plage plausible est rejetée (ligne signalée plutôt qu'insérée fausse).
 */
function combiner(dateVal: unknown, heureVal: unknown): Date | null {
  if (dateVal == null || dateVal === 'N/A' || dateVal === '-') return null;
  let d: Date;
  if (dateVal instanceof Date) d = new Date(dateVal);
  else if (typeof dateVal === 'number') d = depuisSerialExcel(dateVal);
  else if (/^\d{4,6}(\.\d+)?$/.test(String(dateVal).trim())) d = depuisSerialExcel(Number(dateVal));
  else d = new Date(String(dateVal));
  if (Number.isNaN(d.getTime())) return null;
  // Garde-fou : le rapport NOC ne peut contenir que des dates « récentes ».
  const annee = d.getFullYear();
  if (annee < 2015 || annee > 2035) return null;
  if (heureVal instanceof Date) {
    d.setHours(heureVal.getUTCHours(), heureVal.getUTCMinutes(), 0, 0);
  } else if (typeof heureVal === 'string' && /^\d{1,2}:\d{2}/.test(heureVal.trim())) {
    const [h, m] = heureVal.trim().split(':').map((x) => parseInt(x, 10));
    d.setHours(h, m, 0, 0);
  } else if (typeof heureVal === 'number' && heureVal >= 0 && heureVal < 1) {
    const mins = Math.round(heureVal * 24 * 60);
    d.setHours(Math.floor(mins / 60), mins % 60, 0, 0);
  }
  return d;
}

const cell = (row: { getCell(i: number): { value: unknown } }, i: number): unknown => {
  const v = row.getCell(i).value;
  if (v && typeof v === 'object' && 'result' in (v as object)) return (v as { result: unknown }).result;
  if (v && typeof v === 'object' && 'text' in (v as object)) return (v as { text: unknown }).text;
  return v;
};

/**
 * Import de la feuille « Events » uniquement. Idempotent : l'index d'unicité (site, technologie, fréquence,
 * début) fait qu'un ré-import du rapport cumulatif ne crée pas de doublons.
 */
export async function importCoupures(req: Request, res: Response, next: NextFunction) {
  try {
    // Import DÉSACTIVÉ par défaut : les coupures naissent de la détection OSS
    // et de la saisie du NOC. Reverser un rapport Excel par-dessus recrée des
    // lignes en double et réécrit un historique déjà rapproché. Le refus est
    // ici, et pas seulement dans l'écran : une requête directe doit échouer.
    if (getNum('coupures.importRapportActif', 0) !== 1) {
      throw new AppError(
        "L'import du rapport de supervision est désactivé. Pour le rouvrir : Administration → "
        + 'Paramètres système → « Autoriser l\'import du rapport de supervision NOC » à 1.',
        403,
      );
    }
    if (!req.file) throw new AppError('Fichier .xlsx requis', 400);

    // Rapprochement par nom normalisé (comme l'import de sites).
    const sites = await prisma.site.findMany({ select: { id: true, nom: true, code: true } });
    const parNom = new Map<string, string>();
    for (const s of sites) { parNom.set(norm(s.nom), s.id); parNom.set(norm(s.code), s.id); }

    let crees = 0, doublons = 0;
    const nonApparies = new Map<string, number>();
    const erreurs: Array<{ feuille: string; ligne: number; message: string }> = [];
    const lots: Array<Record<string, unknown>> = [];

    // Traitement d'une ligne d'une feuille utile (Events / SITES HUAWEI).
    type LigneXlsx = { getCell(i: number): { value: unknown }; number: number };
    const traiterLigne = (nomFeuille: string, technoParDefaut: string | null, row: LigneXlsx) => {
      {
        const n = row.number;
        if (n === 1) return; // en-têtes
        const siteBrut = cell(row, 1);
        if (!siteBrut || String(siteBrut).trim() === '') return;
        const siteId = parNom.get(norm(siteBrut));
        if (!siteId) {
          nonApparies.set(String(siteBrut).trim(), (nonApparies.get(String(siteBrut).trim()) ?? 0) + 1);
          return;
        }
        const debut = combiner(cell(row, 5), cell(row, 6));
        if (!debut) { erreurs.push({ feuille: nomFeuille, ligne: n, message: 'date de début illisible' }); return; }
        let fin = combiner(cell(row, 7), cell(row, 8));
        if (fin && fin < debut) {
          // Rapport NOC : fin à cheval sur minuit dont la COLONNE DATE n'a pas
          // été incrémentée (23h50 → 00h20 « le même jour »). Si l'écart est
          // inférieur à 24 h, c'est ce cas — on répare. Au-delà, la ligne est
          // incohérente : on la signale et on l'écarte, car la contrainte
          // d'intégrité en base (date_fin >= date_debut) refuserait tout le
          // lot d'insertion — c'est un 500 sur l'import entier sinon.
          if (debut.getTime() - fin.getTime() < 86_400_000) {
            fin = new Date(fin.getTime() + 86_400_000);
          } else {
            erreurs.push({ feuille: nomFeuille, ligne: n, message: `rétablissement (${fin.toISOString().slice(0, 16)}) antérieur au début (${debut.toISOString().slice(0, 16)}) - ligne écartée` });
            return;
          }
        }
        const technoBrut = String(cell(row, 2) ?? '').trim();
        // « 2G/3G/4G » (toutes technos) → coupure SITE entier.
        // « 2G/4G » du rapport = coupure PARTIELLE multi-technologies, conservée
        // en valeur combinée (ordre canonique) — plus interprétée « site
        // entier ». SITE explicite ou les quatre technos → SITE.
        const technologie = technoParDefaut ?? (() => {
          const tokens = [...new Set(technoBrut.toUpperCase().split(/[^0-9A-Z]+/))]
            .filter((t) => ['SITE', '2G', '3G', '4G', '5G'].includes(t));
          if (!tokens.length) return technoBrut || 'SITE';
          if (tokens.includes('SITE') || ['2G', '3G', '4G', '5G'].every((t) => tokens.includes(t))) return 'SITE';
          return ['2G', '3G', '4G', '5G'].filter((t) => tokens.includes(t)).join('/');
        })();
        const freq = String(cell(row, 3) ?? '').trim();
        lots.push({
          siteId,
          technologie: technologie.slice(0, 12),
          frequence: freq && freq !== '-' ? freq.slice(0, 30) : null,
          secteur: String(cell(row, 4) ?? '').trim().slice(0, 20) || null,
          dateDebut: debut,
          dateFin: fin,
          downtimeMinutes: fin ? minutesEntre(debut, fin) : null,
          heureContact: combiner(cell(row, 13), cell(row, 12)),
          technicienContacte: String(cell(row, 14) ?? '').trim().slice(0, 100) || null,
          dateArriveeSite: combiner(cell(row, 15), cell(row, 16)),
          intervenants: String(cell(row, 18) ?? '').trim().slice(0, 200) || null,
          cause: String(cell(row, 19) ?? '').trim().slice(0, 300) || null,
          actions: String(cell(row, 20) ?? '').trim().slice(0, 300) || null,
          typeAlarme: String(cell(row, 21) ?? '').trim().slice(0, 10).toUpperCase() || null,
          nocEngineer: String(cell(row, 23) ?? '').trim().slice(0, 100) || null,
          observations: String(cell(row, 22) ?? '').trim() || null,
        });
      }
    };

    // Lecture EN FLUX : le classeur NOC contient des feuilles énormes (« Data »
    // déclarée sur toute la grille Excel) — le chargement complet dépassait la
    // limite mémoire du conteneur (1 Go) et faisait tomber l'API (502).
    // Ici : ligne à ligne (~90 Mo de pointe), feuilles inutiles ignorées.
    // Seule la feuille « Events » fait foi (décision métier) — les autres
    // feuilles du classeur sont parcourues sans être importées.
    const FEUILLES: Record<string, string | null> = { Events: null };
    const lecteur = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from(req.file.buffer), {
      entries: 'emit', sharedStrings: 'cache', hyperlinks: 'ignore', styles: 'ignore', worksheets: 'emit',
    });
    for await (const ws of lecteur) {
      const nomFeuille = (ws as unknown as { name?: string }).name ?? '';
      const utile = nomFeuille in FEUILLES;
      for await (const row of ws) {
        if (!utile) continue; // itération nécessaire pour avancer le flux, rien n'est stocké
        traiterLigne(nomFeuille, FEUILLES[nomFeuille], row as unknown as LigneXlsx);
      }
    }
    if (!lots.length && !nonApparies.size) throw new AppError("Aucune feuille « Events » / « SITES HUAWEI » exploitable", 400);

    // Nettoyage des valeurs textuelles parasites du rapport (« - », « N/A », « #N/A »).
    for (const l of lots) {
      for (const k of ['technicienContacte', 'intervenants', 'cause', 'actions', 'typeAlarme', 'nocEngineer', 'observations'] as const) {
        const v = l[k];
        if (typeof v === 'string' && ['-', 'N/A', '#N/A', ''].includes(v.trim())) l[k] = null;
      }
    }

    // UN site = UNE coupure SITE ouverte, quelle que soit la source : une ligne
    // SITE encore EN COURS dont le site a déjà une coupure SITE ouverte (le plus
    // souvent la détection AUTO, horodatée par l'OSS à une heure différente du
    // rapport) créait une SECONDE ligne - et le site comptait double dans les
    // héritées du regroupement. Ces lignes sont sautées : la panne est déjà
    // suivie, l'OSS la clôturera à la reconnexion.
    let dejaCouvertes = 0;
    {
      const lignesSiteOuvertes = lots.filter((l) => l.technologie === 'SITE' && !(l.dateFin instanceof Date));
      if (lignesSiteOuvertes.length) {
        const sitesDejaOuverts = new Set((await prisma.coupureReseau.findMany({
          where: {
            technologie: 'SITE', dateFin: null,
            siteId: { in: [...new Set(lignesSiteOuvertes.map((l) => String(l.siteId)))] },
          },
          select: { siteId: true },
        })).map((c) => c.siteId));
        if (sitesDejaOuverts.size) {
          const avant = lots.length;
          const gardees = lots.filter((l) =>
            !(l.technologie === 'SITE' && !(l.dateFin instanceof Date) && sitesDejaOuverts.has(String(l.siteId))));
          lots.length = 0; lots.push(...gardees);
          dejaCouvertes = avant - lots.length;
        }
      }
    }

    // createMany + skipDuplicates : l'index d'unicité absorbe le ré-import.
    for (let i = 0; i < lots.length; i += 500) {
      try {
        const res2 = await prisma.coupureReseau.createMany({
          data: lots.slice(i, i + 500) as never,
          skipDuplicates: true,
        });
        crees += res2.count;
      } catch (e) {
        // Une contrainte d'intégrité (CHECK/FK) rejette TOUT le lot de 500 :
        // remonter un 422 détaillé plutôt qu'un « erreur interne » muet.
        const detail = e instanceof Error ? e.message.split('\n').pop() : String(e);
        logger.error(`[coupures] import rejeté par la base (lignes ${i + 1}–${i + 500}):`, e);
        throw new AppError(
          `Import refusé : les lignes ${i + 1}–${Math.min(i + 500, lots.length)} du fichier contiennent des données incompatibles (dates, site ou technologie). Corrigez ces lignes et réimportez.`,
          422
        );
      }
    }
    doublons = lots.length - crees;

    // Apurement au ré-import : une coupure déjà en base ENCORE OUVERTE dont le
    // rapport apporte désormais la date de rétablissement est CLÔTURÉE (fin +
    // downtime recalculé, infos d'intervention reprises). Le stock d'obsolètes
    // se résorbe donc en ré-important simplement le dernier rapport NOC.
    let clotureesParImport = 0;
    let incidentsResolus = 0;
    const avecFin = lots.filter((l) => l.dateFin instanceof Date);
    if (avecFin.length) {
      const ouvertes = await prisma.coupureReseau.findMany({
        where: { dateFin: null, siteId: { in: [...new Set(avecFin.map((l) => String(l.siteId)))] } },
        select: { id: true, siteId: true, technologie: true, frequence: true, dateDebut: true, incidentId: true },
      });
      const cleDe = (siteId: string, techno: string, freq: string | null, debut: Date) =>
        `${siteId}|${techno}|${freq ?? '-'}|${debut.getTime()}`;
      const parCle = new Map(ouvertes.map((o) => [cleDe(o.siteId, o.technologie, o.frequence, o.dateDebut), o.id]));
      const maj: { id: string; data: Record<string, unknown> }[] = [];
      for (const l of avecFin) {
        const id = parCle.get(cleDe(String(l.siteId), String(l.technologie), (l.frequence as string | null), l.dateDebut as Date));
        if (!id) continue;
        parCle.delete(cleDe(String(l.siteId), String(l.technologie), (l.frequence as string | null), l.dateDebut as Date));
        maj.push({
          id,
          data: {
            dateFin: l.dateFin,
            downtimeMinutes: minutesEntre(l.dateDebut as Date, l.dateFin as Date),
            ...(l.cause ? { cause: l.cause } : {}),
            ...(l.actions ? { actions: l.actions } : {}),
            ...(l.intervenants ? { intervenants: l.intervenants } : {}),
            ...(l.dateArriveeSite ? { dateArriveeSite: l.dateArriveeSite } : {}),
          },
        });
      }
      // Incidents des coupures apurées : à reboucler après la clôture. Sans ce
      // rebouclage — le trou exact du scénario « le site remonte via le rapport,
      // personne ne va sur site » — l'incident restait OUVERT à perpétuité,
      // avec escalade horaire et SMS de situation sans fin.
      const finParIncident = new Map<string, Date>();
      const incidentDeCoupure = new Map(ouvertes.map((o) => [o.id, o.incidentId]));
      for (const m of maj) {
        const incId = incidentDeCoupure.get(m.id);
        const fin = m.data.dateFin as Date;
        if (!incId || !(fin instanceof Date)) continue;
        const deja = finParIncident.get(incId);
        if (!deja || fin > deja) finParIncident.set(incId, fin); // la DERNIÈRE remontée fait foi
      }

      for (let i = 0; i < maj.length; i += 100) {
        await prisma.$transaction(
          maj.slice(i, i + 100).map((m) => prisma.coupureReseau.update({ where: { id: m.id }, data: m.data }))
        );
      }
      clotureesParImport = maj.length;

      for (const [incId, fin] of finParIncident) {
        const resolu = await prisma.$transaction((tx) => resoudreIncidentSiPlusDeCoupure(tx, incId, fin));
        if (resolu) { incidentsResolus++; void notifierResolutionAutomatique(incId); }
      }
    }

    // Reclassement des impacts d'aval AVANT le rattachement : les lignes de même
    // fenêtre dont un site amont figure dans le groupe deviennent HÉRITÉES →
    // un seul incident sera créé, sur le site origine.
    // reduce (pas de spread) : Math.min(...tableau) dépasse la pile d'appels
    // au-delà de ~100 000 lignes.
    const plusAncien = lots.reduce<number | null>((min, l) => {
      const t = (l.dateDebut as Date).getTime();
      return min == null || t < min ? t : min;
    }, null);
    const heriteesDetectees = await detecterHeriteesImport(plusAncien != null ? new Date(plusAncien) : undefined);

    // Les coupures importées ENCORE EN COURS obtiennent leur incident terrain
    // (groupé par site) — l'historique déjà rétabli n'en crée jamais.
    const incidentsCrees = await rattacherIncidentsCoupures(
      req.user!.id,
      [...new Set(lots.map((l) => String(l.siteId)))]
    );

    await auditLog(req.user!.id, 'CREATE', 'coupure_reseau', undefined, { import: true, crees, doublons, clotureesParImport, incidentsResolus, heriteesDetectees, incidentsCrees }, req);
    emettreCoupuresChangees({ action: 'import' });
    res.json({
      success: true,
      data: {
        lignes: lots.length,
        crees,
        doublonsIgnores: doublons + dejaCouvertes,
        dejaCouvertesParDetection: dejaCouvertes,
        clotureesParImport,
        incidentsResolus,
        heriteesDetectees,
        incidentsCrees,
        sitesNonApparies: [...nonApparies.entries()].map(([site, lignes]) => ({ site, lignes })).sort((a, b) => b.lignes - a.lignes),
        erreurs: erreurs.slice(0, 50),
      },
    });
  } catch (err) { next(err); }
}

// ── Rapport de disponibilité réseau ─────────────────────────────────────────

async function calculerDisponibiliteReseau(req: Request) {
    const mois = req.query.mois ? Math.max(1, Math.min(24, parseInt(String(req.query.mois), 10))) : 3;
    const maintenant = new Date();
    // Période libre (date_debut/date_fin, jours en UTC comme les heures NOC) :
    // remplace la fenêtre glissante en mois. Une fin future est ramenée à
    // maintenant — le futur n'a pas de downtime et fausserait la dispo %.
    const duQ = req.query.date_debut ? new Date(`${String(req.query.date_debut)}T00:00:00.000Z`) : null;
    const auQ = req.query.date_fin ? new Date(`${String(req.query.date_fin)}T23:59:59.999Z`) : null;
    const libre = !!(duQ && auQ && !Number.isNaN(duQ.getTime()) && !Number.isNaN(auQ.getTime()));
    let depuis: Date;
    let finFenetre = maintenant;
    if (libre) {
      if (auQ! <= duQ!) throw new AppError('Période invalide : la date de fin doit suivre le début', 422);
      if (duQ! >= maintenant) throw new AppError('Période invalide : le début est dans le futur', 422);
      depuis = duQ!;
      finFenetre = auQ! < maintenant ? auQ! : maintenant;
    } else {
      depuis = new Date(); depuis.setMonth(depuis.getMonth() - mois); depuis.setHours(0, 0, 0, 0);
    }
    const fenetreMin = minutesEntre(depuis, finFenetre);

    // Filtres facultatifs. Technologies : une coupure SITE coupe TOUTES les
    // technos, elle est donc toujours incluse dès qu'une techno est demandée.
    // Alarmes : les coupures SANS type (dont les AUTO OSS) sont exclues par ce
    // filtre — c'est le comportement attendu (« montre-moi les FO »).
    const TECHNOS_VALIDES = new Set(['SITE', '2G', '3G', '4G', '5G']);
    const technosSel = String(req.query.technologies ?? '')
      .split(',').map((t) => t.trim().toUpperCase()).filter((t) => TECHNOS_VALIDES.has(t));
    const alarmesSel = String(req.query.alarmes ?? '')
      .split(',').map((a) => a.trim().toUpperCase()).filter(Boolean);

    // Périmètre : un prestataire ne voit que la disponibilité de SES lots ;
    // les internes (NOC/direction) voient tout + la déclinaison par prestataire.
    const perimetre = await sitePerimetre(req.user!.id);
    const restreint = isRestreint(perimetre);
    // Zone de maintenance : la dispo d'UNE zone (celle d'un FME). La déclinaison
    // par prestataire, calculée sur des lots entiers, n'a alors plus de sens.
    const zone = filtreZone(req.query.zone_id);
    const parZone = 'zoneMaintenanceId' in zone;
    const filtreSite = { ...(restreint ? perimetre : {}), ...zone };
    const whereSite = { isActive: true, ...filtreSite };

    const [coupures, nbSites, lots] = await Promise.all([
      prisma.coupureReseau.findMany({
        where: {
          OR: [{ dateFin: null }, { dateFin: { gte: depuis } }],
          dateDebut: { lte: finFenetre },
          // Règle validée avec l'exploitant : une détection AUTO (OSS) ne compte
          // dans le rapport OFFICIEL qu'une fois PRISE EN CHARGE par le NOC.
          // Les brutes restent un sas d'attente — visibles sur la liste et la
          // carte, sans peser sur la dispo publiée ni sur les prestataires.
          AND: [{ OR: [{ source: { not: 'OSS' } }, { priseEnChargePar: { not: null } }] }],
          // OR de contains : les valeurs combinées (« 2G/4G ») comptent pour
          // chacune de leurs technologies dans le rapport filtré.
          ...(technosSel.length
            ? { OR: [...new Set([...technosSel, 'SITE'])].map((t) => ({ technologie: { contains: t } })) }
            : {}),
          ...(alarmesSel.length ? { typeAlarme: { in: alarmesSel } } : {}),
          ...(restreint || parZone ? { site: filtreSite } : {}),
        },
        // `select` explicite : l'`include` seul ramenait TOUTES les colonnes,
        // dont `observations` (text illimité) — 1 Ko par ligne au lieu de 200 o.
        select: {
          siteId: true, dateDebut: true, dateFin: true, typeAlarme: true,
          causeCategorie: true, origine: true,
          site: { select: { id: true, nom: true, region: true, lotId: true } },
        },
      }),
      prisma.site.count({ where: whereSite }),
      restreint || parZone ? Promise.resolve([]) : prisma.lot.findMany({
        select: {
          id: true,
          _count: { select: { sites: { where: { isActive: true } } } },
          assignments: { select: { prestataireId: true, scope: true, prestataire: { select: { nom: true } } } },
        },
      }),
    ]);

    // ⚠️ Le rapport NOC produit UNE LIGNE PAR TECHNOLOGIE pour une même panne :
    // toutes les durées passent donc par une UNION D'INTERVALLES par site avant
    // d'être sommées (sinon un site entier coupé 6 h comptait 24 h).
    const ivSite = new Map<string, Intervalle[]>();
    const ivEnergie = new Map<string, Intervalle[]>();
    const ivEnvironnement = new Map<string, Intervalle[]>();
    const ivActif = new Map<string, Intervalle[]>();
    const ivPassif = new Map<string, Intervalle[]>();
    const ivAlarme = new Map<string, Intervalle[]>(); // clé « alarme|site »
    const parSite = new Map<string, { nom: string; region: string; downtime: number; coupures: number; enCours: number }>();
    const parAlarme = new Map<string, { type: string; coupures: number; downtime: number }>();
    let enCours = 0;

    // Évaluation par prestataire (vue interne) : agrégats sur les sites de ses lots.
    interface EvalPresta {
      nom: string; nbSites: number; coupures: number; enCours: number; sitesTouches: Set<string>;
      iv: Map<string, Intervalle[]>; ivActif: Map<string, Intervalle[]>; ivPassif: Map<string, Intervalle[]>; ivNonClasse: Map<string, Intervalle[]>;
    }
    const parPresta = new Map<string, EvalPresta>();
    const prestasDuLot = new Map<string, { prestataireId: string; nom: string }[]>();
    for (const lot of lots) {
      const uniques = new Map<string, string>();
      for (const a of lot.assignments) uniques.set(a.prestataireId, a.prestataire.nom);
      prestasDuLot.set(lot.id, [...uniques.entries()].map(([prestataireId, nom]) => ({ prestataireId, nom })));
      for (const [prestataireId, nom] of uniques) {
        const e = parPresta.get(prestataireId) ?? {
          nom, nbSites: 0, coupures: 0, enCours: 0, sitesTouches: new Set<string>(),
          iv: new Map<string, Intervalle[]>(), ivActif: new Map<string, Intervalle[]>(),
          ivPassif: new Map<string, Intervalle[]>(), ivNonClasse: new Map<string, Intervalle[]>(),
        };
        e.nbSites += lot._count.sites;
        parPresta.set(prestataireId, e);
      }
    }

    for (const c of coupures) {
      // Downtime borné à la fenêtre d'analyse : une coupure ouverte court
      // jusqu'à la fin de fenêtre (= maintenant, sauf période libre passée).
      const debut = c.dateDebut < depuis ? depuis : c.dateDebut;
      const finBrute = c.dateFin ?? finFenetre;
      const fin = finBrute > finFenetre ? finFenetre : finBrute;
      if (fin <= depuis || debut >= fin) continue;
      const iv: Intervalle = { debut, fin };
      if (!c.dateFin) enCours++;
      pousser(ivSite, c.siteId, iv);
      if (c.typeAlarme && ALARMES_ENERGIE.has(c.typeAlarme)) pousser(ivEnergie, c.siteId, iv);
      if (c.typeAlarme && ALARMES_ENVIRONNEMENT.has(c.typeAlarme)) pousser(ivEnvironnement, c.siteId, iv);
      if (c.causeCategorie === 'ACTIF') pousser(ivActif, c.siteId, iv);
      else if (c.causeCategorie === 'PASSIF') pousser(ivPassif, c.siteId, iv);

      const ps = parSite.get(c.siteId) ?? { nom: c.site.nom, region: c.site.region, downtime: 0, coupures: 0, enCours: 0 };
      ps.coupures += 1; if (!c.dateFin) ps.enCours += 1;
      parSite.set(c.siteId, ps);

      // Sans type et « NA » (non attribué) fusionnent sous N/A — même sens.
      const ta = (!c.typeAlarme || c.typeAlarme === 'NA') ? 'N/A' : c.typeAlarme;
      const pa = parAlarme.get(ta) ?? { type: ta, coupures: 0, downtime: 0 };
      pa.coupures += 1; parAlarme.set(ta, pa);
      pousser(ivAlarme, `${ta}|${c.siteId}`, iv);

      // L'imputation par prestataire EXCLUT les coupures héritées : l'aval d'une
      // panne amont n'est pas de la responsabilité du prestataire du site aval
      // (le downtime global, lui, les compte — l'indisponibilité est réelle).
      if (c.site.lotId && c.origine !== 'HERITEE') {
        for (const { prestataireId } of prestasDuLot.get(c.site.lotId) ?? []) {
          const e = parPresta.get(prestataireId);
          if (!e) continue;
          e.coupures += 1; if (!c.dateFin) e.enCours += 1;
          pousser(e.iv, c.siteId, iv);
          if (c.causeCategorie === 'ACTIF') pousser(e.ivActif, c.siteId, iv);
          else if (c.causeCategorie === 'PASSIF') pousser(e.ivPassif, c.siteId, iv);
          else pousser(e.ivNonClasse, c.siteId, iv);
          e.sitesTouches.add(c.siteId);
        }
      }
    }

    // Unions par site puis somme : une panne listée sur 4 technologies ne compte
    // qu'une fois.
    const downtimeTotal = minutesUnionParCle(ivSite);
    const downtimeEnergie = minutesUnionParCle(ivEnergie);
    const downtimeEnvironnement = minutesUnionParCle(ivEnvironnement);
    const downtimeActif = minutesUnionParCle(ivActif);
    const downtimePassif = minutesUnionParCle(ivPassif);
    for (const [siteId, ps] of parSite) ps.downtime = minutesUnion(ivSite.get(siteId) ?? []);
    for (const [ta, pa] of parAlarme) {
      pa.downtime = [...ivAlarme.entries()]
        .filter(([k]) => k.startsWith(`${ta}|`))
        .reduce((s, [, liste]) => s + minutesUnion(liste), 0);
    }
    const nonClasse = Math.max(0, downtimeTotal - downtimeActif - downtimePassif);
    // Liste COMPLÈTE triée (la page n'affiche que le top 15, l'export prend tout).
    const sitesTous = [...parSite.values()]
      .map((s) => ({ ...s, downtimeHeures: Math.round(s.downtime / 60), dispoPct: Math.max(0, Math.round((1 - s.downtime / fenetreMin) * 1000) / 10) }))
      .sort((a, b) => b.downtime - a.downtime);
    const nomZone = !parZone ? null
      : zone.zoneMaintenanceId
        ? (await prisma.zoneMaintenance.findUnique({ where: { id: zone.zoneMaintenanceId }, select: { nom: true } }))?.nom ?? null
        : 'Sans zone';
    const donnees = {
        periodeMois: mois,
        periodeLibre: libre,
        periodeLibelle: libre
          ? `du ${depuis.toLocaleDateString('fr-FR', { timeZone: 'UTC' })} au ${finFenetre.toLocaleDateString('fr-FR', { timeZone: 'UTC' })}`
          : `sur ${mois} mois`,
        perimetreRestreint: restreint,
        // Zone filtrée (nom affiché en titre des écrans et exports), ou null.
        zone: nomZone,
        kpis: {
          coupures: coupures.filter((c) => (c.dateFin ?? finFenetre) > depuis && c.dateDebut < finFenetre).length,
          enCours,
          downtimeHeures: Math.round(downtimeTotal / 60),
          partEnergiePct: downtimeTotal > 0 ? Math.round((downtimeEnergie / downtimeTotal) * 100) : 0,
          partEnvironnementPct: downtimeTotal > 0 ? Math.round((downtimeEnvironnement / downtimeTotal) * 100) : 0,
          // Split par responsabilité : ACTIF (radio/transmission), PASSIF (énergie/environnement).
          downtimeActifHeures: Math.round(downtimeActif / 60),
          downtimePassifHeures: Math.round(downtimePassif / 60),
          downtimeNonClasseHeures: Math.round(nonClasse / 60),
          partPassifPct: downtimeTotal > 0 ? Math.round((downtimePassif / downtimeTotal) * 100) : 0,
          sitesTouches: parSite.size,
          nbSites,
        },
        topSites: sitesTous.slice(0, 15),
        parTypeAlarme: [...parAlarme.values()]
          .map((a) => ({ ...a, downtimeHeures: Math.round(a.downtime / 60) }))
          .sort((a, b) => b.downtime - a.downtime),
        // Vue interne uniquement : évaluation de chaque prestataire sur son périmètre.
        parPrestataire: restreint || parZone ? undefined : [...parPresta.values()]
          .map((e) => {
            const dt = minutesUnionParCle(e.iv);
            return {
              nom: e.nom,
              nbSites: e.nbSites,
              coupures: e.coupures,
              enCours: e.enCours,
              sitesTouches: e.sitesTouches.size,
              downtimeHeures: Math.round(dt / 60),
              downtimeActifHeures: Math.round(minutesUnionParCle(e.ivActif) / 60),
              downtimePassifHeures: Math.round(minutesUnionParCle(e.ivPassif) / 60),
              downtimeNonClasseHeures: Math.round(minutesUnionParCle(e.ivNonClasse) / 60),
              // Dispo moyenne du parc du prestataire (minutes site×fenêtre).
              dispoPct: e.nbSites > 0 ? Math.max(0, Math.round((1 - dt / (fenetreMin * e.nbSites)) * 1000) / 10) : 100,
            };
          })
          .sort((a, b) => b.downtimeHeures - a.downtimeHeures),
    };
    return { donnees, sitesTous, technosSel, alarmesSel };
}

export async function getDisponibiliteReseau(req: Request, res: Response, next: NextFunction) {
  try {
    const { donnees } = await calculerDisponibiliteReseau(req);
    res.json({ success: true, data: donnees });
  } catch (err) { next(err); }
}

/**
 * PRISE EN CHARGE d'une coupure (typiquement une détection AUTO OSS) : le NOC
 * adopte l'événement, et le système raisonne sur la TOPOLOGIE :
 *   1. il remonte la chaîne de transmission — le site le plus HAUT ayant une
 *      coupure SITE ouverte est la racine réelle (une rafale de détections
 *      AUTO sur un axe est presque toujours UNE panne amont) ;
 *   2. toutes les coupures SITE ouvertes de l'aval de cette racine (y compris
 *      celle cliquée si elle n'est pas la racine) sont reclassées HÉRITÉES —
 *      la liste retombe à un événement racine, l'imputation SLA est juste ;
 *   3. la racine est marquée prise en charge (qui / quand).
 * Les coupures déjà liées à un incident ne sont pas touchées.
 */
/**
 * VALIDATION A POSTERIORI d'une détection automatique DÉJÀ CLÔTURÉE : la fait
 * entrer dans le rapport de disponibilité sans rien déclencher sur le terrain.
 *   - réservée aux détections OSS non encore adoptées (une saisie manuelle
 *     compte déjà ; un événement déjà pris en charge aussi) ;
 *   - garde-fou de durée minimale (oss.dureeMinValidationCloturee) contre les
 *     micro-battements OSS de quelques secondes ;
 *   - estampille SILENCIEUSE de tout l'arbre clôturé (racine + héritées) :
 *     aucun incident, aucun SMS.
 */
/**
 * Technicien appelé par le NOC au moment où il adopte l'événement : c'est
 * précisément là qu'il passe l'appel, et la colonne existe déjà au rapport
 * NOC. Optionnel — jamais écrasé par un vide (une saisie antérieure reste).
 */
function lireTechnicienContacte(req: Request): string | null {
  const brut = (req.body as { technicienContacte?: unknown })?.technicienContacte;
  if (typeof brut !== 'string') return null;
  return brut.trim().slice(0, 100) || null;
}

async function validerEvenementCloture(
  req: Request,
  res: Response,
  coupure: { id: string; source: string; priseEnChargePar: string | null; coupureOrigineId: string | null; dateDebut: Date; dateFin: Date | null; downtimeMinutes: number | null },
) {
  if (coupure.priseEnChargePar) throw new AppError('Événement déjà pris en charge - déjà compté dans la disponibilité.', 422);

  // Remonte à la racine de l'arbre clôturé via le lien stocké coupureOrigineId.
  let rootId = coupure.id;
  let cur = coupure.coupureOrigineId;
  for (let i = 0; cur && i < 30; i++) {
    const parent = await prisma.coupureReseau.findUnique({ where: { id: cur }, select: { id: true, coupureOrigineId: true } });
    if (!parent) break;
    rootId = parent.id; cur = parent.coupureOrigineId;
  }
  const root = await prisma.coupureReseau.findUnique({
    where: { id: rootId },
    select: { id: true, siteId: true, dateDebut: true, dateFin: true, downtimeMinutes: true, source: true },
  });
  if (!root) throw new AppError('Coupure introuvable', 404);
  if (root.source !== 'OSS') {
    throw new AppError('Seule une détection automatique clôturée se valide a posteriori (une saisie manuelle compte déjà).', 422);
  }
  // Durée de l'ÉVÉNEMENT (racine) vs seuil configurable.
  const seuil = getNum('oss.dureeMinValidationCloturee', 5);
  const duree = root.downtimeMinutes ?? (root.dateFin ? minutesEntre(root.dateDebut, root.dateFin) : 0);
  if (duree < seuil) {
    throw new AppError(`Coupure trop courte (${duree} min < ${seuil} min) pour être comptée dans la disponibilité.`, 422);
  }
  // Collecte l'arbre clôturé : racine + toutes ses descendantes (coupureOrigineId).
  const ids = new Set<string>([root.id]);
  let frontier = [root.id];
  for (let depth = 0; depth < 50 && frontier.length; depth++) {
    const kids = await prisma.coupureReseau.findMany({ where: { coupureOrigineId: { in: frontier } }, select: { id: true } });
    frontier = [];
    for (const k of kids) if (!ids.has(k.id)) { ids.add(k.id); frontier.push(k.id); }
  }

  const moi = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { nom: true, prenom: true } });
  const nom = [moi?.prenom, moi?.nom].filter(Boolean).join(' ') || 'NOC';
  const quand = new Date();
  // Estampille SILENCIEUSE — seulement les lignes non encore adoptées.
  const maj = await prisma.coupureReseau.updateMany({
    where: { id: { in: [...ids] }, priseEnChargePar: null },
    data: { priseEnChargePar: nom, priseEnChargeLe: quand, nocEngineer: nom },
  });
  if (maj.count === 0) throw new AppError('Rien à valider : cet événement est déjà compté.', 422);
  const technicienContacte = lireTechnicienContacte(req);
  if (technicienContacte) {
    await prisma.coupureReseau.update({ where: { id: root.id }, data: { technicienContacte } });
  }

  await auditLog(req.user!.id, 'UPDATE', 'coupure_reseau', root.id, {
    validationCloturee: true, depuisCoupure: coupure.id, lignesValidees: maj.count, dureeMin: duree,
  }, req);
  emettreCoupuresChangees({ action: 'priseEnCharge', racineId: root.id });
  res.json({
    success: true,
    data: {
      racineId: root.id,
      valideeCloturee: true,
      lignesValidees: maj.count,
      dureeMin: duree,
      priseEnChargePar: nom,
      incident: null,
    },
  });
}

/**
 * DÉTACHER DE L'AMONT (NOC) : la machine s'est trompée d'attribution.
 *
 * Le classement automatique absorbe un aval tombé jusqu'à une heure AVANT sa
 * racine — fenêtre voulue, parce qu'en coupure d'énergie régionale l'aval tombe
 * le premier (sa batterie est plus petite). Le revers est qu'une vraie panne
 * locale survenue dans cette fenêtre peut se faire absorber. Seul un humain
 * peut trancher : ce site-là est tombé pour SA cause.
 *
 * Réservé au NOC (et à l'administrateur) : c'est lui qui qualifie.
 */
export async function detacherAmont(req: Request, res: Response, next: NextFunction) {
  try {
    const c = await prisma.coupureReseau.findUnique({
      where: { id: req.params.id },
      select: { id: true, siteId: true, origine: true, coupureOrigineId: true, observations: true, dateFin: true },
    });
    if (!c) throw new AppError('Coupure introuvable', 404);
    await assertSiteInPerimetre(req.user!.id, c.siteId);
    if (c.origine !== 'HERITEE') throw new AppError('Cette coupure est déjà une racine : rien à détacher.', 422);

    const moi = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { nom: true, prenom: true } });
    const par = moi ? `${moi.prenom} ${moi.nom}`.trim() : 'le NOC';
    const amont = c.coupureOrigineId
      ? await prisma.coupureReseau.findUnique({ where: { id: c.coupureOrigineId }, select: { site: { select: { nom: true } } } })
      : null;
    const motif = String((req.body as { motif?: unknown })?.motif ?? '').trim().slice(0, 200);
    const updated = await prisma.coupureReseau.update({
      where: { id: c.id },
      data: {
        origine: 'LOCALE',
        coupureOrigineId: null,
        observations: `${c.observations ? c.observations + '\n' : ''}[DÉTACHÉE] Détachée de l'amont${amont?.site?.nom ? ` ${amont.site.nom}` : ''} par ${par}${motif ? ` : ${motif}` : ''}. Cause locale à qualifier.`,
      },
    });
    await auditLog(req.user!.id, 'UPDATE', 'coupure_reseau', c.id, { action: 'detacher_amont', ancienAmont: c.coupureOrigineId, motif }, req);
    emettreCoupuresChangees({ action: 'detacherAmont', id: c.id });
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

/**
 * Remonte la chaîne de transmission et renvoie les sites situés en AMONT.
 *
 * Partagé par l'écran (qui ne propose que des amonts réels) et par la garde du
 * rattachement (qui refuse le reste) : deux implémentations auraient fini par
 * diverger, et l'écran aurait proposé des choix que l'API refuse.
 * Borné à 30 sauts : une boucle dans le référentiel ne doit pas tourner à vide.
 */
async function sitesAmont(siteId: string): Promise<string[]> {
  const sites = await prisma.site.findMany({ select: { id: true, parentTransmissionId: true } });
  const parent = new Map(sites.map((s) => [s.id, s.parentTransmissionId]));
  const amonts: string[] = [];
  let curseur = parent.get(siteId) ?? null;
  for (let saut = 0; curseur && saut < 30; saut++) {
    if (amonts.includes(curseur)) break; // boucle de référentiel
    amonts.push(curseur);
    curseur = parent.get(curseur) ?? null;
  }
  return amonts;
}

/**
 * Coupures AMONT encore ouvertes auxquelles cette coupure peut être rattachée.
 * L'écran n'offre ainsi que des choix qui passeront la garde du rattachement.
 */
/**
 * Un entraînement est-il PLAUSIBLE entre cette coupure et cette candidate amont ?
 *
 * Même matière que le classement automatique, mais appliquée après coup : le
 * NOC peut rattacher une coupure DÉJÀ CLÔTURÉE à un amont lui aussi clôturé —
 * le cas courant est celui du NOC qui comprend après coup qu'un site n'était
 * qu'un écho de la panne amont. Rien d'autre ne bouge : ni l'heure de début,
 * ni la durée, seulement l'imputation de la cause.
 *
 * @returns null si le rattachement est recevable, sinon le motif du refus.
 */
export function motifRefusRattachement(
  aval: { dateDebut: Date; dateFin: Date | null },
  racine: { dateDebut: Date; dateFin: Date | null },
  fenetreMin: number,
  maintenant: Date = new Date(),
): string | null {
  // Un aval ENCORE COUPÉ ne se rattache qu'à un amont encore coupé : sinon le
  // balayage de reclassement le détacherait de lui-même au passage suivant.
  if (!aval.dateFin && racine.dateFin) {
    return 'Cet amont est déjà rétabli alors que ce site est toujours coupé : sa cause est désormais la sienne.';
  }
  // L'aval peut tomber AVANT son amont (coupure d'énergie régionale : sa
  // batterie est plus petite), mais pas des heures avant — c'est la fenêtre
  // d'entraînement du classement automatique.
  const avanceMin = Math.round((racine.dateDebut.getTime() - aval.dateDebut.getTime()) / 60_000);
  if (avanceMin > fenetreMin) {
    return `Ce site est tombé ${avanceMin} min avant l'amont, au-delà de la fenêtre d'entraînement (${fenetreMin} min) : les deux pannes sont distinctes.`;
  }
  // Et les deux indisponibilités doivent se RECOUVRIR : deux pannes qui ne se
  // croisent jamais ne peuvent pas être la même.
  const finAval = aval.dateFin ?? maintenant;
  const finRacine = racine.dateFin ?? maintenant;
  if (racine.dateDebut > finAval || finRacine < aval.dateDebut) {
    return "Les deux périodes d'indisponibilité ne se recouvrent pas : cette coupure ne peut pas découler de celle-là.";
  }
  return null;
}

export async function amontsPossibles(req: Request, res: Response, next: NextFunction) {
  try {
    const c = await prisma.coupureReseau.findUnique({
      where: { id: req.params.id },
      select: { id: true, siteId: true, dateDebut: true, dateFin: true },
    });
    if (!c) throw new AppError('Coupure introuvable', 404);
    await assertSiteInPerimetre(req.user!.id, c.siteId);
    const amonts = await sitesAmont(c.siteId);
    if (!amonts.length) return res.json({ success: true, data: [] });
    const fenetreMin = getNum('oss.fenetreEntrainementMin', 60);
    // Une coupure clôturée se rattache à un amont lui aussi clôturé : on ne
    // borne donc plus aux amonts ouverts, on borne à ce qui s'est passé AUTOUR
    // de cette coupure — la plausibilité est tranchée juste après, par la même
    // règle que l'écriture, pour que l'écran n'offre aucun choix qui serait
    // ensuite refusé.
    const candidates = await prisma.coupureReseau.findMany({
      where: {
        siteId: { in: amonts },
        id: { not: c.id },
        dateDebut: { lte: c.dateFin ?? new Date() },
        ...(c.dateFin ? {} : { dateFin: null }),
      },
      select: {
        id: true, technologie: true, dateDebut: true, dateFin: true, origine: true,
        site: { select: { nom: true } },
      },
      orderBy: { dateDebut: 'desc' },
      take: 50,
    });
    const recevables = candidates.filter((a) => motifRefusRattachement(c, a, fenetreMin) === null);
    res.json({ success: true, data: recevables });
  } catch (err) { next(err); }
}

/**
 * RATTACHER À UN AMONT (NOC) : la réciproque — cette coupure locale fait en
 * réalité partie d'une panne amont déjà ouverte.
 *
 * La cible doit être sur un site situé en AMONT dans la chaîne de transmission :
 * exiger l'ascendance interdit par construction les cycles (A hérite de B qui
 * hérite de A) et les rattachements fantaisistes. Une coupure CLÔTURÉE se
 * rattache elle aussi, à un amont clôturé : c'est le cas du NOC qui comprend
 * après coup qu'un site n'était qu'un écho — voir motifRefusRattachement pour
 * les conditions (fenêtre d'entraînement, recouvrement des périodes).
 */
export async function rattacherAmont(req: Request, res: Response, next: NextFunction) {
  try {
    const cibleId = String((req.body as { coupureOrigineId?: unknown })?.coupureOrigineId ?? '');
    if (!cibleId) throw new AppError('Coupure amont à rattacher requise', 400);
    const c = await prisma.coupureReseau.findUnique({
      where: { id: req.params.id },
      select: { id: true, siteId: true, origine: true, observations: true, dateDebut: true, dateFin: true },
    });
    if (!c) throw new AppError('Coupure introuvable', 404);
    await assertSiteInPerimetre(req.user!.id, c.siteId);
    const racine = await prisma.coupureReseau.findUnique({
      where: { id: cibleId },
      select: { id: true, siteId: true, dateDebut: true, dateFin: true, priseEnChargePar: true, priseEnChargeLe: true, site: { select: { nom: true } } },
    });
    if (!racine) throw new AppError('Coupure amont introuvable', 404);
    if (racine.id === c.id || racine.siteId === c.siteId) throw new AppError('Une coupure ne peut pas hériter d\'elle-même.', 422);
    const refus = motifRefusRattachement(c, racine, getNum('oss.fenetreEntrainementMin', 60));
    if (refus) throw new AppError(refus, 422);

    // Ascendance réelle, via le MÊME parcours que l'écran : sans elle on
    // pourrait rattacher n'importe quoi à n'importe quoi et fabriquer un cycle.
    const estAmont = (await sitesAmont(c.siteId)).includes(racine.siteId);
    if (!estAmont) {
      throw new AppError(
        `${racine.site?.nom ?? 'Ce site'} n'est pas en amont de ce site dans la chaîne de transmission : rattachement refusé.`,
        422,
      );
    }

    const moi = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { nom: true, prenom: true } });
    const par = moi ? `${moi.prenom} ${moi.nom}`.trim() : 'le NOC';
    const updated = await prisma.coupureReseau.update({
      where: { id: c.id },
      data: {
        origine: 'HERITEE',
        coupureOrigineId: racine.id,
        // L'adoption de la racine couvre tout l'événement (même règle qu'au
        // reclassement automatique de la prise en charge).
        ...(racine.priseEnChargePar ? { priseEnChargePar: racine.priseEnChargePar, priseEnChargeLe: racine.priseEnChargeLe } : {}),
        observations: `${c.observations ? c.observations + '\n' : ''}[RATTACHÉE] Rattachée à l'amont ${racine.site?.nom ?? ''} par ${par}${c.dateFin ? ' (après clôture : horaires et durée inchangés)' : ''}.`,
      },
    });
    await auditLog(req.user!.id, 'UPDATE', 'coupure_reseau', c.id, { action: 'rattacher_amont', racine: racine.id }, req);
    emettreCoupuresChangees({ action: 'rattacherAmont', id: c.id });
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

export async function prendreEnChargeCoupure(req: Request, res: Response, next: NextFunction) {
  try {
    const coupure = await prisma.coupureReseau.findUnique({
      where: { id: req.params.id },
      select: { id: true, siteId: true, dateFin: true, technologie: true, dateDebut: true, source: true, priseEnChargePar: true, coupureOrigineId: true, downtimeMinutes: true },
    });
    if (!coupure) throw new AppError('Coupure introuvable', 404);
    // Événement DÉJÀ CLÔTURÉ (auto-rétabli) : on ne peut plus envoyer personne
    // sur le terrain, mais la prise en charge sert AUSSI à valider l'événement
    // pour la disponibilité (règle « AUTO comptée seulement si prise en
    // charge »). On bascule alors en VALIDATION SILENCIEUSE — aucun incident,
    // aucun SMS, on estampille seulement l'arbre clôturé pour qu'il compte.
    if (coupure.dateFin) return await validerEvenementCloture(req, res, coupure);
    // Créer les héritées pour l'aval SANS détection propre (sites non
    // rapprochés OSS) : activé par défaut — c'est ce qui rend la dispo juste.
    const creerAvalManquant = (req.body as { creerAvalManquant?: boolean })?.creerAvalManquant !== false;
    // Armement PAR VALIDATION HUMAINE : la prise en charge peut déclencher le
    // terrain (incident CRITIQUE + SMS passifs + push techniciens). Décoché par
    // défaut : la passerelle SMS est réelle, le NOC choisit en connaissance.
    const creerIncident = (req.body as { creerIncident?: boolean })?.creerIncident === true;

    const sites = await prisma.site.findMany({
      where: { isActive: true },
      select: { id: true, nom: true, parentTransmissionId: true, nodeId: true },
    });
    const parId = new Map(sites.map((s) => [s.id, s]));

    // 1. Racine = le plus haut ancêtre (chaîne amont, ≤30 sauts) qui a une
    //    coupure SITE ouverte. Par défaut : la coupure cliquée elle-même.
    let racine = coupure;
    let cursor = parId.get(coupure.siteId)?.parentTransmissionId ?? null;
    for (let saut = 0; cursor && saut < 30; saut++) {
      const coupAmont = await prisma.coupureReseau.findFirst({
        where: { siteId: cursor, technologie: 'SITE', dateFin: null },
        orderBy: { dateDebut: 'asc' },
        select: { id: true, siteId: true, dateFin: true, technologie: true, dateDebut: true, source: true, priseEnChargePar: true, coupureOrigineId: true, downtimeMinutes: true },
      });
      if (coupAmont) racine = coupAmont;
      cursor = parId.get(cursor)?.parentTransmissionId ?? null;
    }

    // 2. Aval de la racine (BFS sur parentTransmissionId).
    const enfants = new Map<string, string[]>();
    for (const s of sites) {
      if (!s.parentTransmissionId) continue;
      const l = enfants.get(s.parentTransmissionId); if (l) l.push(s.id); else enfants.set(s.parentTransmissionId, [s.id]);
    }
    const avalIds: string[] = [];
    const file = [racine.siteId];
    while (file.length) {
      const id = file.shift()!;
      for (const e of enfants.get(id) ?? []) { avalIds.push(e); file.push(e); }
    }

    const moi = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { nom: true, prenom: true } });
    const nom = [moi?.prenom, moi?.nom].filter(Boolean).join(' ') || 'NOC';
    const quand = new Date();

    // L'adoption couvre TOUT l'événement : la racine, les locales reclassées
    // et les héritées déjà rattachées — c'est elle qui les fait entrer au
    // rapport officiel (règle « AUTO comptée seulement si prise en charge »).
    const reclassees = avalIds.length
      ? await prisma.coupureReseau.updateMany({
          where: {
            siteId: { in: avalIds }, technologie: 'SITE', dateFin: null,
            origine: 'LOCALE', incidentId: null, id: { not: racine.id },
          },
          data: { origine: 'HERITEE', coupureOrigineId: racine.id, priseEnChargePar: nom, priseEnChargeLe: quand },
        })
      : { count: 0 };
    // Héritées ORPHELINES : encore ouvertes mais accrochées à une racine déjà
    // clôturée (rebond de l'amont) - ré-adoptées par la racine courante.
    const orphelines = avalIds.length
      ? await prisma.coupureReseau.updateMany({
          where: {
            siteId: { in: avalIds }, technologie: 'SITE', dateFin: null,
            origine: 'HERITEE', incidentId: null,
            id: { not: racine.id }, coupureOrigineId: { not: racine.id },
            coupureOrigine: { dateFin: { not: null } },
          },
          data: { coupureOrigineId: racine.id, priseEnChargePar: nom, priseEnChargeLe: quand },
        })
      : { count: 0 };
    // Héritées de RANG 2 : accrochées à une coupure AVAL encore ouverte (nées
    // ainsi par l'ordre de parcours du flux OSS quand la racine est parsée en
    // dernier). Remontées à la racine : sans ça elles n'apparaissent pas dans
    // les « impactés » de la racine et surtout ÉCHAPPENT à l'estampille
    // d'adoption — donc au rapport NOC et à la disponibilité.
    const imbriquees = avalIds.length
      ? await prisma.coupureReseau.updateMany({
          where: {
            siteId: { in: avalIds }, technologie: 'SITE', dateFin: null,
            origine: 'HERITEE', incidentId: null,
            id: { not: racine.id }, coupureOrigineId: { not: racine.id },
            coupureOrigine: { dateFin: null, siteId: { in: avalIds } },
          },
          data: { coupureOrigineId: racine.id, priseEnChargePar: nom, priseEnChargeLe: quand },
        })
      : { count: 0 };
    await prisma.coupureReseau.updateMany({
      where: { coupureOrigineId: racine.id, dateFin: null, priseEnChargePar: null },
      data: { priseEnChargePar: nom, priseEnChargeLe: quand },
    });

    // Héritées MANQUANTES : UNIQUEMENT les sites aval AVEUGLES (sans nodeId,
    // invisibles de l'OSS) sans coupure ouverte — leur indisponibilité doit
    // exister et compter. Les sites VISIBLES encore debout (batteries) n'ont
    // rien à recevoir : leur détection réelle arrivera à leur chute, avec la
    // bonne heure, et héritera de l'adoption — créer ici les datait du début
    // racine (indispo surévaluée) et absorbait leur vraie détection en doublon.
    let heriteesCreees = 0;
    if (creerAvalManquant && avalIds.length) {
      const couverts = new Set(
        (await prisma.coupureReseau.findMany({
          where: { siteId: { in: avalIds }, technologie: 'SITE', dateFin: null },
          select: { siteId: true },
        })).map((c) => c.siteId)
      );
      const manquants = avalIds.filter((id) => !couverts.has(id) && !parId.get(id)?.nodeId?.trim());
      if (manquants.length) {
        const crees = await prisma.coupureReseau.createMany({
          data: manquants.map((siteId) => ({
            siteId,
            technologie: 'SITE',
            origine: 'HERITEE',
            source: 'OSS',
            coupureOrigineId: racine.id,
            dateDebut: racine.dateDebut,
            nocEngineer: nom,
            priseEnChargePar: nom,
            priseEnChargeLe: quand,
            observations: 'Héritée créée à la prise en charge - site aval sans détection OSS propre.',
          })),
          // Index unique (site, technologie, fréquence, début) posé en SQL par
          // la migration 0029 : une héritée DÉJÀ CLÔTURÉE au même instant
          // (prise en charge annulée, cycle panne/rétablissement) faisait
          // tomber tout l'appel en conflit - on saute simplement le doublon.
          skipDuplicates: true,
        });
        heriteesCreees = crees.count;
      }
    }

    // Trace : qui a pris en charge, quand — le nom remplace AUTO-OSS.
    const technicienContacte = lireTechnicienContacte(req);
    await prisma.coupureReseau.update({
      where: { id: racine.id },
      data: {
        priseEnChargePar: nom, priseEnChargeLe: quand, nocEngineer: nom,
        ...(technicienContacte ? { technicienContacte } : {}),
      },
    });

    // ── Déclenchement terrain (optionnel) : incident sur la RACINE ──────────
    // Une panne = un incident, même logique que l'import NOC (verrou par site,
    // réutilisation d'un incident encore ouvert). Site entier uniquement.
    let incidentInfo: { id: string; reference: string | null; reutilise: boolean } | null = null;
    if (creerIncident) {
      incidentInfo = await declencherTerrainRacine(racine.id, { nom, declarePar: req.user!.id });
    }

    await auditLog(req.user!.id, 'UPDATE', 'coupure_reseau', racine.id, {
      priseEnCharge: true, depuisCoupure: coupure.id, heriteesReclassees: reclassees.count + orphelines.count + imbriquees.count, heriteesCreees,
      incidentCree: incidentInfo && !incidentInfo.reutilise ? incidentInfo.id : undefined,
      incidentReutilise: incidentInfo?.reutilise ? incidentInfo.id : undefined,
    }, req);
    emettreCoupuresChangees({ action: 'priseEnCharge', racineId: racine.id });
    res.json({
      success: true,
      data: {
        racineId: racine.id,
        racineSiteNom: parId.get(racine.siteId)?.nom ?? '-',
        estRacine: racine.id === coupure.id,
        heriteesReclassees: reclassees.count + orphelines.count + imbriquees.count,
        heriteesCreees,
        priseEnChargePar: nom,
        incident: incidentInfo,
      },
    });
  } catch (err) { next(err); }
}

/**
 * ANNULATION d'une prise en charge erronée : défait proprement ce que la
 * prise en charge a fait, pour revenir à l'état « sas brut » et permettre
 * une nouvelle analyse depuis la bonne coupure :
 *   - les héritées FABRIQUÉES pour l'aval aveugle (créées par la prise en
 *     charge, reconnaissables à leur observation) sont SUPPRIMÉES ;
 *   - les autres héritées ouvertes de la racine redeviennent LOCALES
 *     (une prise en charge correcte les re-classera) ;
 *   - l'estampille d'adoption est retirée partout (la racine ressort du
 *     rapport officiel si elle est d'origine OSS).
 * Les héritées déjà rétablies ne sont pas touchées (historique).
 */
const MARQUE_HERITEE_FABRIQUEE = 'Héritée créée à la prise en charge';
export async function annulerPriseEnCharge(req: Request, res: Response, next: NextFunction) {
  try {
    const cliquee = await prisma.coupureReseau.findUnique({
      where: { id: req.params.id },
      select: { id: true, origine: true, coupureOrigineId: true, priseEnChargePar: true, source: true },
    });
    if (!cliquee) throw new AppError('Coupure introuvable', 404);
    // Depuis une héritée, on remonte à la racine porteuse de l'adoption.
    const racineId = cliquee.origine === 'HERITEE' && cliquee.coupureOrigineId ? cliquee.coupureOrigineId : cliquee.id;
    const racine = await prisma.coupureReseau.findUnique({
      where: { id: racineId },
      select: { id: true, priseEnChargePar: true, source: true, incidentId: true },
    });
    if (!racine?.priseEnChargePar) throw new AppError("Cette coupure n'est pas prise en charge", 422);
    // Terrain déjà déclenché (incident + SMS partis) : annuler l'adoption
    // sortirait la coupure du rapport en laissant l'incident actif - traiter
    // l'incident d'abord (le clôturer ou le supprimer), puis annuler.
    if (racine.incidentId) {
      throw new AppError(
        "Un incident terrain est rattaché à cette prise en charge - clôturez ou supprimez l'incident avant d'annuler l'adoption.",
        422
      );
    }

    const [supprimees, redeclassees] = await prisma.$transaction([
      prisma.coupureReseau.deleteMany({
        where: {
          coupureOrigineId: racine.id, dateFin: null, source: 'OSS', incidentId: null,
          observations: { startsWith: MARQUE_HERITEE_FABRIQUEE },
        },
      }),
      prisma.coupureReseau.updateMany({
        where: { coupureOrigineId: racine.id, dateFin: null },
        data: { origine: 'LOCALE', coupureOrigineId: null, priseEnChargePar: null, priseEnChargeLe: null },
      }),
      prisma.coupureReseau.update({
        where: { id: racine.id },
        data: {
          priseEnChargePar: null, priseEnChargeLe: null,
          ...(racine.source === 'OSS' ? { nocEngineer: 'AUTO-OSS' } : {}),
        },
      }),
    ]);

    await auditLog(req.user!.id, 'UPDATE', 'coupure_reseau', racine.id, {
      annulationPriseEnCharge: true, heriteesSupprimees: supprimees.count, heriteesRedeclassees: redeclassees.count,
    }, req);
    emettreCoupuresChangees({ action: 'annulationPriseEnCharge', racineId: racine.id });
    res.json({
      success: true,
      data: { racineId: racine.id, heriteesSupprimees: supprimees.count, heriteesRedeclassees: redeclassees.count },
    });
  } catch (err) { next(err); }
}

/**
 * Situation en direct pour la page Coupures : compteurs des onglets, bandeau
 * de synthèse et file « à qualifier » — périmètre prestataire appliqué.
 */
/** Libellé métier d'une trace d'audit de coupure, à partir des formes connues. */
function libelleAuditCoupure(action: string, brut: unknown, surCetteLigne: boolean): string {
  const d = (brut ?? {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' ? v : 0);
  const suffixeRacine = surCetteLigne ? '' : ' - sur la coupure racine de l\'événement';
  if (action === 'CREATE') {
    const technos = Array.isArray(d.technologies) ? (d.technologies as string[]).join('/') : '';
    const impactes = n(d.sitesImpactes);
    return `Déclaration de la coupure${technos ? ` (${technos})` : ''}${impactes > 1 ? ` - ${impactes} sites impactés` : ''}`;
  }
  if (action === 'DELETE') {
    return `Suppression (saisie erronée)${n(d.heriteesSupprimees) ? ` - ${n(d.heriteesSupprimees)} héritée(s) supprimée(s)` : ''}`;
  }
  if (action === 'UPDATE') {
    if (d.priseEnCharge === true) {
      const morceaux = [`Prise en charge de la détection automatique`];
      if (n(d.heriteesReclassees)) morceaux.push(`${n(d.heriteesReclassees)} coupure(s) aval reclassée(s)`);
      if (n(d.heriteesCreees)) morceaux.push(`${n(d.heriteesCreees)} héritée(s) créée(s)`);
      if (d.incidentCree) morceaux.push('intervention terrain déclenchée');
      if (d.incidentReutilise) morceaux.push('rattachée à l\'incident déjà ouvert');
      return morceaux.join(' - ') + suffixeRacine;
    }
    if (d.validationCloturee === true) {
      return `Validation a posteriori - comptée dans la disponibilité (durée ${n(d.dureeMin)} min${n(d.lignesValidees) > 1 ? `, ${n(d.lignesValidees)} lignes` : ''})${suffixeRacine}`;
    }
    if (d.annulationPriseEnCharge === true) {
      return `Annulation de la prise en charge - ${n(d.heriteesRedeclassees)} coupure(s) redevenue(s) locale(s)${n(d.heriteesSupprimees) ? `, ${n(d.heriteesSupprimees)} héritée(s) supprimée(s)` : ''}${suffixeRacine}`;
    }
    if (d.action === 'reouverture_noc') return 'Réouverture de l\'incident lié (coupure toujours constatée)';
    const morceaux: string[] = [];
    if (d.cloture === true) morceaux.push('clôture');
    // Clé historique accentuée telle qu'enregistrée.
    if (n(d['hériteesCloturees'])) morceaux.push(`${n(d['hériteesCloturees'])} héritée(s) clôturée(s)`);
    if (d.incidentRouvert) morceaux.push('incident rouvert');
    if (d.incidentResolu) morceaux.push('incident résolu');
    if (d.ancienDebut) morceaux.push('début corrigé');
    if (d.nouvelleTechnologie) morceaux.push(`requalifiée ${String(d.nouvelleTechnologie) === 'SITE' ? 'Site entier' : d.nouvelleTechnologie}`);
    if (d.nouveauSiteId) morceaux.push('site corrigé');
    // À défaut d'un fait marquant, on nomme les champs réellement modifiés.
    if (!morceaux.length && Array.isArray(d.champs) && d.champs.length) {
      const LISIBLE: Record<string, string> = {
        cause: 'cause', causeCategorie: 'catégorie de cause', actions: 'actions effectuées',
        typeAlarme: 'type d\'alarme', intervenants: 'intervenants', technicienContacte: 'technicien contacté',
        frequence: 'fréquence', secteur: 'secteur', observations: 'observations',
        dateFin: 'heure de rétablissement', dateDebut: 'heure de début', technologie: 'technologie',
        downtimeMinutes: 'durée',
      };
      const noms = (d.champs as string[]).map((c) => LISIBLE[c] ?? c);
      return `Modification - ${noms.join(', ')}`;
    }
    return morceaux.length ? `Modification - ${morceaux.join(', ')}` : 'Modification de la fiche';
  }
  return action;
}

/**
 * Historique des actions sur UNE ligne du rapport : traces d'audit de la
 * coupure elle-même + celles portées par sa racine (prise en charge,
 * annulation… s'enregistrent sur la racine de l'événement) + la réouverture
 * de l'incident lié (tracée côté incidents avec le lien coupureId).
 */
export async function getHistoriqueCoupure(req: Request, res: Response, next: NextFunction) {
  try {
    const c = await prisma.coupureReseau.findUnique({
      where: { id: req.params.id },
      select: { id: true, siteId: true, coupureOrigineId: true },
    });
    if (!c) throw new AppError('Coupure introuvable', 404);
    await assertSiteInPerimetre(req.user!.id, c.siteId);
    const ids = [c.id, ...(c.coupureOrigineId ? [c.coupureOrigineId] : [])];
    const entrees = await prisma.auditLog.findMany({
      where: {
        OR: [
          { resource: 'coupure_reseau', resourceId: { in: ids } },
          { resource: 'incidents', details: { path: ['coupureId'], equals: c.id } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 100,
      include: { user: { select: { nom: true, prenom: true } } },
    });
    res.json({
      success: true,
      data: entrees.map((e) => ({
        date: e.createdAt,
        par: [e.user?.prenom, e.user?.nom].filter(Boolean).join(' ') || '-',
        libelle: libelleAuditCoupure(e.action, e.details, e.resourceId === c.id),
      })),
    });
  } catch (err) { next(err); }
}

export async function getCoupuresStats(req: Request, res: Response, next: NextFunction) {
  try {
    const perimetre = await sitePerimetre(req.user!.id);
    const restreint = isRestreint(perimetre);
    // Prestataires : le sas AUTO non adopté est invisible (cf. whereCoupures) —
    // leurs tuiles ne comptent que ce que leur liste montre.
    const surSite = {
      ...(restreint ? { site: perimetre } : {}),
      ...(restreint ? { AND: [{ OR: [{ source: { not: 'OSS' } }, { priseEnChargePar: { not: null } }] }] } : {}),
    };
    const ilYaUneHeure = new Date(Date.now() - 3600_000);
    const [enCours, enCoursSiteEntier, enCoursHeritees, terminees, nouvellesDerniereHeure, aQualifier, plusAncienne, enCoursAuto] =
      await Promise.all([
        prisma.coupureReseau.count({ where: { dateFin: null, ...surSite } }),
        prisma.coupureReseau.count({ where: { dateFin: null, technologie: 'SITE', ...surSite } }),
        prisma.coupureReseau.count({ where: { dateFin: null, origine: 'HERITEE', ...surSite } }),
        prisma.coupureReseau.count({ where: { dateFin: { not: null }, ...surSite } }),
        prisma.coupureReseau.count({ where: { dateDebut: { gte: ilYaUneHeure }, ...surSite } }),
        // RACINES seulement : une héritée n'a jamais de qualification propre.
        // En cours ET clôturées : une ligne auto-rétablie sans cause/alarme
        // sortait du compteur à sa clôture et n'attirait plus jamais l'œil —
        // le rapport partait avec des colonnes vides. Borné à 30 jours
        // glissants pour rester actionnable (l'historique importé ne noie pas
        // la tuile).
        prisma.coupureReseau.count({
          where: {
            origine: 'LOCALE',
            dateDebut: { gte: new Date(Date.now() - 30 * 86_400_000) },
            OR: [{ typeAlarme: null }, { causeCategorie: null }, { cause: null }, { actions: null }],
            ...surSite,
          },
        }),
        prisma.coupureReseau.findFirst({
          where: { dateFin: null, origine: 'LOCALE', ...surSite },
          orderBy: { dateDebut: 'asc' },
          select: { dateDebut: true, technologie: true, site: { select: { nom: true } } },
        }),
        // Sas AUTO = détections OSS non encore prises en charge - RACINES
        // seulement, comme l'onglet qu'il compte (les héritées suivent leur
        // racine, elles ne sont pas « à traiter » individuellement).
        prisma.coupureReseau.count({ where: { dateFin: null, source: 'OSS', priseEnChargePar: null, origine: 'LOCALE', ...surSite } }),
      ]);
    // Dernier passage OSS. Les listes de diagnostic (eNodeB non rapprochés,
    // NodeID en conflit, coupures sans signal) sont des alertes de MAINTENANCE
    // du référentiel : elles se corrigent sur la fiche du site, ce qui est le
    // travail de l'administrateur. On ne les envoie donc qu'à lui — d'autant
    // qu'elles nomment des sites et des identifiants réseau hors périmètre,
    // qui n'ont rien à faire dans la réponse servie à un prestataire.
    // L'HORODATAGE reste servi à tous : c'est la preuve de vie du collecteur,
    // et le NOC doit pouvoir savoir que son écran ne reflète plus la réalité.
    const bilanOss = await prisma.systemSettings.findUnique({ where: { key: 'oss.dernierBilan' } });
    const bilanBrut = (bilanOss?.value ?? null) as Record<string, unknown> | null;
    const syncOss = bilanBrut && req.user!.role !== 'ADMIN'
      ? { quand: bilanBrut.quand }
      : bilanBrut;
    res.json({
      success: true,
      data: {
        syncOss,
        enCours, enCoursSiteEntier, enCoursHeritees, terminees, nouvellesDerniereHeure, aQualifier, plusAncienne,
        enCoursAuto,
        // Rapport NOC = racines manuelles + AUTO adoptées (aligné sur l'onglet).
        enCoursManuel: Math.max(0, enCours - enCoursHeritees - enCoursAuto),
        // Prestataire rattaché : le web masque l'aiguillage sources (leur sas
        // AUTO est vide par construction).
        perimetreRestreint: restreint,
        // Le bouton d'import suit le réglage : les réglages eux-mêmes ne sont
        // lisibles que par un ADMIN, or cet écran est celui du NOC.
        importRapportActif: getNum('coupures.importRapportActif', 0) === 1,
      },
    });
  } catch (err) { next(err); }
}

/**
 * Export xlsx/PDF de la disponibilité réseau — mêmes filtres que la page
 * (période glissante ou libre, technologies, types d'alarme, périmètre) ;
 * la feuille Sites contient la liste COMPLÈTE, pas seulement le top 15.
 */
export async function exportDisponibiliteReseau(req: Request, res: Response, next: NextFunction) {
  try {
    const { donnees, sitesTous, technosSel, alarmesSel } = await calculerDisponibiliteReseau(req);
    const k = donnees.kpis;
    const sousTitre = [
      donnees.periodeLibelle,
      technosSel.length ? `technologies : ${technosSel.join(', ')}` : 'toutes technologies',
      alarmesSel.length ? `alarmes : ${alarmesSel.join(', ')}` : 'toutes alarmes',
      donnees.zone ? `zone : ${donnees.zone}` : donnees.perimetreRestreint ? 'périmètre : vos lots' : 'réseau entier',
    ].join(' · ');

    const feuilles: TabularSheet[] = [
      {
        name: 'Synthèse',
        columns: [
          { header: 'Indicateur', key: 'indicateur', width: 38 },
          { header: 'Valeur', key: 'valeur', width: 22 },
        ],
        rows: [
          { indicateur: 'Coupures', valeur: k.coupures },
          { indicateur: 'Coupures en cours', valeur: k.enCours },
          { indicateur: 'Sites touchés', valeur: `${k.sitesTouches} / ${k.nbSites}` },
          { indicateur: 'Downtime cumulé (h)', valeur: k.downtimeHeures },
          { indicateur: 'Part énergie AE/GE/EN (%)', valeur: k.partEnergiePct },
          { indicateur: 'Downtime actif (h)', valeur: k.downtimeActifHeures },
          { indicateur: 'Downtime passif (h)', valeur: k.downtimePassifHeures },
          { indicateur: 'Downtime non classé (h)', valeur: k.downtimeNonClasseHeures },
        ],
      },
      // Clés UNIQUES d'une feuille à l'autre : le sélecteur de colonnes dédoublonne
      // par clé — avec « coupures » partagé entre 3 feuilles, il n'affichait
      // qu'une entrée et la sélection écrasait les colonnes homonymes.
      {
        name: 'Sites',
        columns: [
          { header: 'Site', key: 'siteNom', width: 26 },
          { header: 'Région', key: 'siteRegion', width: 16 },
          { header: 'Coupures', key: 'siteCoupures', width: 10 },
          { header: 'En cours', key: 'siteEnCours', width: 10 },
          { header: 'Downtime (h)', key: 'siteDowntimeHeures', width: 13 },
          { header: 'Dispo (%)', key: 'siteDispoPct', width: 10 },
        ],
        rows: sitesTous.map((s) => ({
          siteNom: s.nom, siteRegion: s.region, siteCoupures: s.coupures,
          siteEnCours: s.enCours, siteDowntimeHeures: s.downtimeHeures, siteDispoPct: s.dispoPct,
        })),
      },
      {
        name: 'Par alarme',
        columns: [
          { header: "Type d'alarme", key: 'alarmeType', width: 14 },
          { header: 'Coupures', key: 'alarmeCoupures', width: 10 },
          { header: 'Downtime (h)', key: 'alarmeDowntimeHeures', width: 13 },
        ],
        rows: donnees.parTypeAlarme.map((a) => ({
          alarmeType: a.type, alarmeCoupures: a.coupures, alarmeDowntimeHeures: a.downtimeHeures,
        })),
      },
    ];
    if (donnees.parPrestataire?.length) {
      feuilles.push({
        name: 'Prestataires',
        columns: [
          { header: 'Prestataire', key: 'prestaNom', width: 24 },
          { header: 'Sites', key: 'prestaNbSites', width: 8 },
          { header: 'Coupures', key: 'prestaCoupures', width: 10 },
          { header: 'Sites touchés', key: 'prestaSitesTouches', width: 12 },
          { header: 'Downtime (h)', key: 'prestaDowntimeHeures', width: 13 },
          { header: 'Passif (h)', key: 'prestaPassifHeures', width: 11 },
          { header: 'Actif (h)', key: 'prestaActifHeures', width: 11 },
          { header: 'Non classé (h)', key: 'prestaNonClasseHeures', width: 13 },
          { header: 'Dispo moyenne (%)', key: 'prestaDispoPct', width: 16 },
        ],
        rows: donnees.parPrestataire.map((p) => ({
          prestaNom: p.nom, prestaNbSites: p.nbSites, prestaCoupures: p.coupures,
          prestaSitesTouches: p.sitesTouches, prestaDowntimeHeures: p.downtimeHeures,
          prestaPassifHeures: p.downtimePassifHeures, prestaActifHeures: p.downtimeActifHeures,
          prestaNonClasseHeures: p.downtimeNonClasseHeures, prestaDispoPct: p.dispoPct,
        })),
      });
    }
    if (req.query.colonnes !== '?') {
      await auditLog(req.user!.id, 'EXPORT', 'coupure_reseau', undefined, { rapport: 'disponibilite-reseau', format: req.params.format, sites: sitesTous.length }, req);
    }
    await sendTabular(res, req.params.format, 'disponibilite-reseau', 'Disponibilité réseau', feuilles, sousTitre);
  } catch (err) { next(err); }
}

/**
 * Export des coupures (xlsx / PDF tabulaire) avec les MÊMES filtres que la
 * liste : période (date_debut/date_fin), statut, technologie, alarme,
 * recherche — et le périmètre prestataire appliqué comme partout.
 */
export async function exportCoupures(req: Request, res: Response, next: NextFunction) {
  try {
    // Sélecteur de colonnes du web : liste des colonnes disponibles (feuille Détail).
    if (req.query.colonnes === '?') {
      return res.json({
        success: true,
        // Sans nom de feuille : la sélection vaut pour « Détail » (Excel) comme pour le PDF, dont la feuille s'appelle autrement.
        data: [{ colonnes: COLONNES_DETAIL.map((c) => ({ key: c.key, header: c.header })) }],
      });
    }

    const where = await whereCoupures(req);
    const brutes = await prisma.coupureReseau.findMany({
      where,
      // Même ordre que l'écran : composite pour les en-cours, sinon chronologie inverse.
      orderBy: req.query.statut === 'EN_COURS'
        ? [{ technologie: 'desc' as const }, { dateDebut: 'asc' as const }]
        : { dateDebut: 'desc' as const },
      take: EXPORT_MAX,
      include: {
        site: { select: { nom: true, region: true } },
        incident: { select: { reference: true } },
        // Qualification de la racine embarquée : les héritées en héritent à
        // l'export quand elles n'ont pas la leur (même repli qu'à l'écran).
        coupureOrigine: { select: { site: { select: { nom: true } }, typeAlarme: true, cause: true, actions: true, causeCategorie: true, intervenants: true, technicienContacte: true } },
      },
    });
    // Comme à l'écran : chaque héritée est regroupée DIRECTEMENT sous sa
    // racine (si elle est dans l'export) - la hiérarchie de la panne se lit
    // de haut en bas. Une héritée dont la racine est hors filtre reste à sa
    // place chronologique.
    const heriteesParRacine = new Map<string, typeof brutes>();
    const tetes: typeof brutes = [];
    for (const c of brutes) {
      if (c.origine === 'HERITEE' && c.coupureOrigineId && brutes.some((r) => r.id === c.coupureOrigineId)) {
        const l = heriteesParRacine.get(c.coupureOrigineId) ?? [];
        l.push(c); heriteesParRacine.set(c.coupureOrigineId, l);
      } else tetes.push(c);
    }
    const rows = tetes.flatMap((c) => [c, ...(heriteesParRacine.get(c.id) ?? [])]);

    const { date_debut, date_fin } = req.query as Record<string, string>;
    const periodeTexte = date_debut || date_fin
      ? `Période : ${date_debut || '…'} → ${date_fin || '…'}`
      : 'Toutes périodes';

    // Repli d'héritage vers la racine (cause structurelle commune) - vaut
    // pour le xlsx ET le PDF.
    const avecHeritage = rows.map((c) => c.origine !== 'HERITEE' ? c : ({
      ...c,
      typeAlarme: c.typeAlarme && c.typeAlarme !== 'NA' ? c.typeAlarme : (c.coupureOrigine?.typeAlarme ?? c.typeAlarme),
      // Cause propre = chute de l'amont ; le texte de la racine précise, ne
      // remplace pas (une ligne lue seule doit dire d'où vient la panne).
      cause: c.cause ?? `Coupure du site amont ${c.coupureOrigine?.site?.nom ?? ''}${c.coupureOrigine?.cause ? ` : ${c.coupureOrigine.cause}` : ''}`,
      actions: c.actions ?? (c.coupureOrigine?.actions ? `Actions sur le site amont : ${c.coupureOrigine.actions}` : null),
      causeCategorie: c.causeCategorie ?? c.coupureOrigine?.causeCategorie ?? null,
      intervenants: c.intervenants ?? c.coupureOrigine?.intervenants ?? null,
      technicienContacte: c.technicienContacte ?? c.coupureOrigine?.technicienContacte ?? null,
    }));

    // Format xlsx → classeur designé (Synthèse + Détail) ; PDF → tableau simple.
    if (req.params.format === 'xlsx') {
      const restreint = isRestreint(await sitePerimetre(req.user!.id));
      const colonnesQ = typeof req.query.colonnes === 'string' && req.query.colonnes
        ? new Set(req.query.colonnes.split(',').map((x) => x.trim()).filter(Boolean))
        : null;
      const wb = construireClasseurCoupures({
        lignes: avecHeritage.map((c) => ({
          siteNom: c.site.nom,
          region: c.site.region,
          technologie: c.technologie,
          dateDebut: c.dateDebut,
          dateFin: c.dateFin,
          downtimeMinutes: c.downtimeMinutes,
          typeAlarme: c.typeAlarme,
          causeCategorie: c.causeCategorie,
          origine: c.origine,
          origineSiteNom: c.coupureOrigine?.site?.nom ?? null,
          source: c.source,
          priseEnChargePar: c.priseEnChargePar ?? null,
          incidentRef: c.incident?.reference ?? null,
          cause: c.cause,
          actions: c.actions,
          intervenants: c.intervenants,
          frequence: c.frequence,
          secteur: c.secteur,
          technicienContacte: c.technicienContacte,
          heureContact: c.heureContact,
          dateArriveeSite: c.dateArriveeSite,
          nocEngineer: c.nocEngineer,
          priseEnChargeLe: c.priseEnChargeLe,
          observations: c.observations,
        })),
        periodeTexte,
        perimetreTexte: restreint ? 'vos lots' : 'réseau entier',
        colonnes: colonnesQ && colonnesQ.size ? colonnesQ : null,
        // La Synthèse est un outil de pilotage : NOC et superviseurs
        // exportent le Détail seul.
        avecSynthese: ['MANAGER', 'ADMIN'].includes(req.user!.role),
      });
      await auditLog(req.user!.id, 'EXPORT', 'coupure_reseau', undefined, { count: rows.length, format: 'xlsx' }, req);
      setXlsxHeaders(res, 'coupures-reseau.xlsx');
      await wb.xlsx.write(res);
      return res.end();
    }

    const fmtDh = (d: Date | null) =>
      d ? d.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lome' }) : '';

    await auditLog(req.user!.id, 'EXPORT', 'coupure_reseau', undefined, { count: rows.length, format: 'pdf' }, req);
    await sendTabular(res, req.params.format, 'coupures-reseau', 'Coupures réseau', [{
      name: 'Coupures',
      columns: [
        { header: 'Site', key: 'site', width: 24 },
        { header: 'Région', key: 'region', width: 16 },
        { header: 'Technologie', key: 'technologie', width: 12 },
        { header: 'Début', key: 'debut', width: 18 },
        { header: 'Fin', key: 'fin', width: 18 },
        { header: 'Downtime', key: 'downtimeMin', width: 14 },
        { header: 'Alarme', key: 'alarme', width: 9 },
        { header: 'Catégorie', key: 'categorie', width: 10 },
        { header: 'Origine', key: 'origine', width: 20 },
        { header: 'Source', key: 'source', width: 22 },
        { header: 'Incident', key: 'incident', width: 16 },
        { header: 'Cause', key: 'cause', width: 34 },
        { header: 'Actions', key: 'actions', width: 34 },
        { header: 'Intervenant(s)', key: 'intervenants', width: 22 },
      ],
      rows: avecHeritage.map((c) => ({
        site: c.origine === 'HERITEE' ? `  ↳ ${c.site.nom}` : c.site.nom,
        region: c.site.region,
        technologie: c.technologie === 'SITE' ? 'Site entier' : c.technologie,
        debut: fmtDh(c.dateDebut),
        fin: c.dateFin ? fmtDh(c.dateFin) : 'EN COURS',
        // PDF = document de lecture : durée lisible (« 2 h 30 »). Le xlsx
        // garde des minutes brutes, calculables dans Excel.
        downtimeMin: c.dateFin ? fmtDuree(c.downtimeMinutes) : 'EN COURS',
        alarme: c.typeAlarme ?? '',
        categorie: c.causeCategorie ?? '',
        // Héritée : le site AMONT responsable est nommé, comme dans le xlsx.
        origine: c.origine === 'HERITEE' ? `← ${c.coupureOrigine?.site?.nom ?? 'amont'}` : 'Locale',
        // Même règle que l'écran : « AUTO » tant que l'OSS pilote (site entier).
        source: c.source !== 'OSS'
          ? 'Manuelle'
          : c.technologie !== 'SITE'
            ? `Requalifiée par ${c.priseEnChargePar ?? 'le NOC'} (issue d'une détection AUTO)`
            : (c.priseEnChargePar ? `AUTO · ${c.priseEnChargePar}` : 'AUTO (non prise en charge)'),
        incident: c.incident?.reference ?? '',
        cause: c.cause ?? '',
        actions: c.actions ?? '',
        intervenants: c.intervenants ?? '',
      })),
    }], `${rows.length} coupure(s) · ${periodeTexte}`);
  } catch (err) { next(err); }
}

// ── Conformité réglementaire ARCEP (arrêté n°005/MENTD/CAB du 12/08/2022) ───
/**
 * DR1 : nombre de fois qu'une même station de base est restée indisponible
 *       ≥ 1 heure pendant les 30 derniers jours — seuil réglementaire ≤ 2.
 * DR2 : délai d'indisponibilité PAR JOUR d'une même station — seuil ≤ 3 h.
 *
 * Station indisponible = coupure SITE ENTIER (racine comme héritée : un site
 * aval entraîné est bien indisponible). Règle officielle partagée avec le
 * rapport de disponibilité : une détection AUTO ne compte qu'une fois PRISE
 * EN CHARGE. Les lignes d'un même site sont fusionnées en ÉPISODES (union
 * d'intervalles) avant tout comptage — une panne = un épisode.
 */
async function calculerConformiteArcep(req: Request) {
  // MOIS CALENDAIRE (définition réglementaire : « au cours du mois », seuil
  // DR1 « par mois ») — mois courant par défaut, mois passés consultables.
  // Bornes en UTC, comme les heures du rapport NOC.
  const maintenant = new Date();
  const moisQ = String(req.query.mois ?? '');
  const m = /^(\d{4})-(\d{2})$/.exec(moisQ);
  const annee = m ? parseInt(m[1], 10) : maintenant.getUTCFullYear();
  const numMois = m ? parseInt(m[2], 10) : maintenant.getUTCMonth() + 1;
  if (numMois < 1 || numMois > 12) throw new AppError('Mois invalide (format AAAA-MM).', 422);
  const depuis = new Date(Date.UTC(annee, numMois - 1, 1));
  if (depuis > maintenant) throw new AppError('Mois invalide : le mois demandé est dans le futur.', 422);
  const finMois = new Date(Date.UTC(annee, numMois, 1));
  const finFenetre = finMois < maintenant ? finMois : maintenant;

  const perimetre = await sitePerimetre(req.user!.id);
  const restreint = isRestreint(perimetre);
  // Conformité d'UNE zone de maintenance (celle d'un FME) si demandée.
  const filtreSite = { ...(restreint ? perimetre : {}), ...filtreZone(req.query.zone_id) };
  const filtre = Object.keys(filtreSite).length > 0;

  const [coupures, sites] = await Promise.all([
    // Toutes les coupures SITE du mois : le filtre d'adoption n'est plus posé
    // en base — on calcule DEUX séries (officielle / exposition réelle).
    prisma.coupureReseau.findMany({
      where: {
        technologie: 'SITE',
        OR: [{ dateFin: null }, { dateFin: { gte: depuis } }],
        dateDebut: { lte: finFenetre },
        ...(filtre ? { site: filtreSite } : {}),
      },
      select: { siteId: true, dateDebut: true, dateFin: true, source: true, priseEnChargePar: true },
    }),
    prisma.site.findMany({
      where: { isActive: true, ...filtreSite },
      select: { id: true, code: true, nom: true, region: true },
    }),
  ]);

  // Bornes du mois : les épisodes encore ouverts (ou débordant sur le mois
  // suivant) sont coupés à la fin du mois analysé — un mois clos ne bouge plus.
  const borneDebut = depuis.getTime();
  const borneFin = finFenetre.getTime();

  // Fusion en épisodes par site (durée RÉELLE conservée : un épisode entamé
  // avant le mois garde son vrai début pour le critère « ≥ 1 h »).
  //  - parSite      : série OFFICIELLE — une détection AUTO ne compte qu'une
  //    fois prise en charge par le NOC (doctrine du rapport de disponibilité) ;
  //  - parSiteReel  : EXPOSITION RÉELLE — toutes les détections, adoptées ou
  //    non : l'usager (et donc l'ARCEP en audit) a subi l'indisponibilité,
  //    que le NOC l'ait qualifiée ou pas.
  const parSite = new Map<string, { debut: number; fin: number }[]>();
  const parSiteReel = new Map<string, { debut: number; fin: number }[]>();
  let detectionsNonAdoptees = 0;
  for (const c of coupures) {
    const fin = Math.min((c.dateFin ?? maintenant).getTime(), borneFin);
    const iv = { debut: c.dateDebut.getTime(), fin };
    parSiteReel.set(c.siteId, [...(parSiteReel.get(c.siteId) ?? []), iv]);
    const officielle = c.source !== 'OSS' || c.priseEnChargePar != null;
    if (officielle) parSite.set(c.siteId, [...(parSite.get(c.siteId) ?? []), iv]);
    else detectionsNonAdoptees++;
  }
  const episodesDe = (l: { debut: number; fin: number }[]) => {
    const tri = [...l].sort((a, b) => a.debut - b.debut);
    const out: { debut: number; fin: number }[] = [];
    for (const iv of tri) {
      const dernier = out[out.length - 1];
      if (dernier && iv.debut <= dernier.fin) dernier.fin = Math.max(dernier.fin, iv.fin);
      else out.push({ ...iv });
    }
    return out;
  };

  const jourUTC = (t: number) => new Date(t).toISOString().slice(0, 10);
  const SEUIL_DR1 = 2;          // épisodes ≥ 1 h autorisés PAR MOIS
  const SEUIL_DR2_MIN = 180;    // 3 h par jour calendaire

  /** DR1 + DR2 d'un site pour un jeu d'intervalles donné. */
  const mesurer = (intervalles: { debut: number; fin: number }[]) => {
    const episodes = episodesDe(intervalles);
    // DR1 : épisodes d'au moins 60 min dont une partie tombe dans le mois.
    const dr1 = episodes.filter((e) => e.fin > borneDebut && (e.fin - e.debut) >= 3_600_000).length;
    // DR2 : indisponibilité par jour calendaire (UTC, comme les heures NOC).
    // Règle exploitant : la durée retenue est CONTINUE et il n'y a PAS de
    // cumul d'épisodes — deux coupures distinctes de 2 h dans la journée ne
    // font pas 4 h. On garde donc, par jour, la PLUS LONGUE indisponibilité
    // continue (épisodes découpés aux frontières de jour et au mois).
    // Le cumul reste calculé, mais seulement à titre indicatif.
    const pireContinuParJour = new Map<string, number>();
    const cumulParJour = new Map<string, number>();
    for (const e of episodes) {
      let cur = Math.max(e.debut, borneDebut);
      const fin = Math.min(e.fin, borneFin);
      while (cur < fin) {
        const finJour = new Date(cur); finJour.setUTCHours(24, 0, 0, 0);
        const morceau = Math.min(fin, finJour.getTime());
        const cle = jourUTC(cur);
        const minutes = Math.round((morceau - cur) / 60_000);
        pireContinuParJour.set(cle, Math.max(pireContinuParJour.get(cle) ?? 0, minutes));
        cumulParJour.set(cle, (cumulParJour.get(cle) ?? 0) + minutes);
        cur = morceau;
      }
    }
    let pireJour: string | null = null; let pireMin = 0; let joursDepassement = 0; let totalMin = 0;
    for (const [j, min] of pireContinuParJour) {
      // Seuil DR2 apprécié sur la plus longue coupure CONTINUE du jour.
      if (min > SEUIL_DR2_MIN) joursDepassement++;
      if (min > pireMin) { pireMin = min; pireJour = j; }
    }
    for (const min of cumulParJour.values()) totalMin += min;
    return {
      dr1, dr1Conforme: dr1 <= SEUIL_DR1,
      joursDepassement, dr2Conforme: joursDepassement === 0,
      // pireJourMinutes = plus longue indisponibilité CONTINUE de ce jour-là
      // (base du verdict DR2) ; totalMinutes = cumul du mois, indicatif.
      pireJour, pireJourMinutes: pireMin, totalMinutes: totalMin,
      conforme: dr1 <= SEUIL_DR1 && joursDepassement === 0,
    };
  };

  const lignes = sites.map((s) => {
    const officiel = mesurer(parSite.get(s.id) ?? []);
    const reel = mesurer(parSiteReel.get(s.id) ?? []);
    return {
      siteId: s.id, code: s.code, nom: s.nom, region: s.region,
      ...officiel,
      // Exposition réelle : mêmes indicateurs, détections non adoptées incluses.
      reel,
      // Vrai seulement si l'écart change le verdict — c'est le risque d'audit.
      ecartVerdict: officiel.conforme && !reel.conforme,
    };
  });

  // Non conformes d'abord, puis les plus touchés.
  lignes.sort((a, b) =>
    Number(a.conforme) - Number(b.conforme)
    || Number(b.ecartVerdict) - Number(a.ecartVerdict)
    || b.totalMinutes - a.totalMinutes);

  const zoneId = filtreZone(req.query.zone_id).zoneMaintenanceId;
  const zone = zoneId === undefined ? null
    : zoneId ? (await prisma.zoneMaintenance.findUnique({ where: { id: zoneId }, select: { nom: true } }))?.nom ?? null
      : 'Sans zone';
  return {
    mois: `${annee}-${String(numMois).padStart(2, '0')}`,
    moisEnCours: finMois > maintenant,
    zone,
    du: depuis, au: finFenetre,
    seuils: { dr1Max: SEUIL_DR1, dr2MaxMinutesParJour: SEUIL_DR2_MIN },
    sitesAnalyses: lignes.length,
    nonConformesDr1: lignes.filter((l) => !l.dr1Conforme).length,
    nonConformesDr2: lignes.filter((l) => !l.dr2Conforme).length,
    nonConformes: lignes.filter((l) => !l.conforme).length,
    // Exposition réelle (détections automatiques non adoptées incluses).
    detectionsNonAdoptees,
    nonConformesReel: lignes.filter((l) => !l.reel.conforme).length,
    sitesEcartVerdict: lignes.filter((l) => l.ecartVerdict).length,
    lignes,
  };
}

export async function getConformiteArcep(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ success: true, data: await calculerConformiteArcep(req) });
  } catch (err) { next(err); }
}

export async function exportConformiteArcep(req: Request, res: Response, next: NextFunction) {
  try {
    const d = await calculerConformiteArcep(req);
    await auditLog(req.user!.id, 'EXPORT', 'coupure_reseau', undefined, { rapport: 'conformite-arcep', mois: d.mois }, req);
    const fmtMin = (m: number) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60 ? `${m % 60} min` : ''}`.trim());
    await sendTabular(res, req.params.format as 'xlsx' | 'pdf', 'conformite-arcep', `Conformité ARCEP (DR1/DR2)${d.zone ? ` - zone ${d.zone}` : ''}`, [{
      name: 'Conformité',
      columns: [
        { header: 'Site', key: 'site', width: 26 },
        { header: 'Code', key: 'code', width: 12 },
        { header: 'Région', key: 'region', width: 12 },
        { header: 'DR1 (épisodes ≥ 1 h dans le mois, seuil ≤ 2)', key: 'dr1', width: 28 },
        { header: 'Jours > 3 h (DR2)', key: 'jours', width: 16 },
        { header: 'Pire jour', key: 'pireJour', width: 14 },
        { header: 'Plus longue coupure continue (pire jour)', key: 'pireMin', width: 30 },
        { header: 'Cumul du mois (indicatif)', key: 'total', width: 22 },
        { header: 'Verdict', key: 'verdict', width: 16 },
        // Exposition réelle : détections automatiques NON adoptées incluses —
        // ce que l'ARCEP verrait, elle ne connaît pas le sas d'adoption.
        { header: 'DR1 réel', key: 'dr1Reel', width: 12 },
        { header: 'Jours > 3 h réels', key: 'joursReel', width: 16 },
        { header: 'Cumul réel du mois (indicatif)', key: 'totalReel', width: 26 },
        { header: 'Verdict réel', key: 'verdictReel', width: 16 },
      ],
      rows: d.lignes.map((l) => ({
        site: l.nom, code: l.code, region: l.region,
        dr1: l.dr1, jours: l.joursDepassement,
        pireJour: l.pireJour ?? '-', pireMin: l.pireJourMinutes ? fmtMin(l.pireJourMinutes) : '-',
        total: l.totalMinutes ? fmtMin(l.totalMinutes) : '-',
        verdict: l.conforme ? 'Conforme' : 'NON CONFORME',
        dr1Reel: l.reel.dr1, joursReel: l.reel.joursDepassement,
        totalReel: l.reel.totalMinutes ? fmtMin(l.reel.totalMinutes) : '-',
        verdictReel: l.reel.conforme ? 'Conforme' : 'NON CONFORME',
      })),
    }], `Mois ${d.mois}${d.moisEnCours ? ' (en cours)' : ''} · durées CONTINUES, sans cumul d'épisodes · colonnes officielles = détections AUTO comptées une fois prises en charge ; colonnes « réelles » = toutes les détections (${d.detectionsNonAdoptees} non adoptée(s) sur le mois)`);
  } catch (err) { next(err); }
}
