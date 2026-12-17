import { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/database';
import { AppError } from '../utils/AppError';
import { auditLog } from '../services/audit.service';
import { cacheService } from '../services/cache.service';
import { sitePerimetre } from '../utils/perimetre';
import { contradictionEnergie, roleGE, rolesPossibles } from '../utils/coherenceEnergie';
import { libellePowerConfig, libelleStatutGE } from '../utils/energy';

const GROUPES_ACTIFS = { where: { isActive: true }, orderBy: { numero: 'asc' as const }, select: { id: true, numero: true, statut: true } };

/**
 * Fiches dont la configuration et le rôle du GE se contredisent.
 *
 * Les derniers relevés CEET et GE accompagnent chaque site : ce sont eux qui
 * disent lequel des deux champs est faux. Un « CEET + GE » sans aucun index
 * CEET est peut-être un « GE uniquement ».
 */
export async function getCoherenceEnergie(req: Request, res: Response, next: NextFunction) {
  try {
    const sites = await prisma.site.findMany({
      where: { isActive: true, ...(await sitePerimetre(req.user!.id)) },
      select: { id: true, nom: true, region: true, powerConfig: true, statutGE: true, groupes: GROUPES_ACTIFS },
      orderBy: [{ powerConfig: 'asc' }, { nom: 'asc' }], // par configuration : la même question se tranche en bloc
    });
    const faux = sites.flatMap((s) => {
      const type = contradictionEnergie(s);
      return type ? [{ ...s, type }] : [];
    });
    const derniers = faux.length
      ? await prisma.releveEnergie.groupBy({
          by: ['siteId', 'source'],
          where: { siteId: { in: faux.map((s) => s.id) }, source: { in: ['CEET', 'GE'] } },
          _max: { dateReleve: true },
        })
      : [];
    const dernier = new Map(derniers.map((d) => [`${d.siteId}:${d.source}`, d._max.dateReleve]));
    res.json({
      success: true,
      data: faux.map((s) => ({
        id: s.id, nom: s.nom, region: s.region, type: s.type,
        configuration: libellePowerConfig(s.powerConfig),
        // Un groupe peut être enregistré alors que la fiche dit « Pas de GE ».
        role: s.statutGE === 'PAS_DE_GE' && s.groupes.length
          ? `${s.groupes.length} groupe(s) enregistré(s)`
          : [...new Set([s.statutGE, ...s.groupes.map((g) => g.statut)])].map(libelleStatutGE).join(' / '),
        roleAttendu: libelleStatutGE(roleGE(s.powerConfig)),
        dernierReleveCEET: dernier.get(`${s.id}:CEET`) ?? null,
        dernierReleveGE: dernier.get(`${s.id}:GE`) ?? null,
      })),
    });
  } catch (err) { next(err); }
}

/**
 * Aligne le RÔLE du GE sur la configuration, pour les sites choisis.
 *
 * Limité aux contradictions de rôle : ajouter ou retirer un groupe ne se décide
 * pas en masse (retirer un GE ferait sortir le site du suivi carburant). Ces
 * cas-là se règlent sur la fiche du site.
 */
export async function alignerRolesGE(req: Request, res: Response, next: NextFunction) {
  try {
    const ids = (req.body as { siteIds?: unknown }).siteIds;
    if (!Array.isArray(ids) || !ids.length || ids.some((i) => typeof i !== 'string')) {
      throw new AppError('Sélectionnez au moins un site.', 400);
    }
    const sites = await prisma.site.findMany({
      where: { AND: [{ id: { in: ids as string[] }, isActive: true }, await sitePerimetre(req.user!.id)] },
      select: { id: true, powerConfig: true, statutGE: true, groupes: GROUPES_ACTIFS },
    });
    const aCorriger = sites.filter((s) => contradictionEnergie(s) === 'ROLE');
    for (const s of aCorriger) {
      const role = roleGE(s.powerConfig);
      const fautifs = s.groupes.filter((g, i) => !rolesPossibles(s.powerConfig, i === 0).includes(g.statut)).map((g) => g.id);
      await prisma.$transaction([
        prisma.site.update({ where: { id: s.id }, data: { statutGE: role } }),
        prisma.groupeElectrogene.updateMany({ where: { id: { in: fautifs } }, data: { statut: role } }),
      ]);
      await auditLog(req.user!.id, 'UPDATE', 'sites', s.id, { before: { statutGE: s.statutGE }, after: { statutGE: role }, motif: 'alignement sur la configuration énergie' }, req);
    }
    if (aCorriger.length) await cacheService.invalidate('sites:geojson*');
    res.json({ success: true, data: { corriges: aCorriger.length, ignores: ids.length - aCorriger.length } });
  } catch (err) { next(err); }
}
