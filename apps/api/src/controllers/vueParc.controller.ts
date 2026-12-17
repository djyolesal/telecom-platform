import { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/database';
import { auditLog } from '../services/audit.service';
import { contratMaintenancePerimetre, sitePerimetre } from '../utils/perimetre';
import { sendTabular } from '../utils/exporter';
import { memo } from '../utils/memo';
import { ColonneParc, colonnesPermises, construireVueParc, filtrer, lireFiltres, LigneParc, trier } from '../services/vueParc.service';

async function lire(req: Request) {
  const userId = req.user!.id;
  const me = await prisma.user.findUnique({ where: { id: userId }, select: { prestataireId: true } });
  const prestataireId = me?.prestataireId ?? null;
  const colonnes = colonnesPermises(req.user!.role, !!prestataireId);
  // Mémo 60 s PAR PÉRIMÈTRE : changer une colonne ou un filtre ne relit pas la base.
  const toutes = await memo(`vue-parc:${prestataireId ?? '*'}`, 60_000, async () => {
    const [siteWhere, maintenanceWhere] = await Promise.all([sitePerimetre(userId), contratMaintenancePerimetre(userId)]);
    return construireVueParc({ siteWhere, maintenanceWhere, prestataireId });
  });
  const q = req.query as Record<string, string>;
  const texte = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const lignes = trier(filtrer(toutes, {
    search: texte(q.search), region: texte(q.region), zone: texte(q.zone),
    prestataire: texte(q.prestataire), energie: texte(q.energie),
    filtres: lireFiltres(q.f, colonnes),
  }, new Date()), q.tri, colonnes);
  return { colonnes, toutes, lignes };
}

const distinct = (lignes: LigneParc[], cle: string, eclater = false) =>
  [...new Set(lignes.flatMap((l) => {
    const v = l.valeurs[cle];
    return v ? (eclater ? String(v).split(' / ') : [String(v)]) : [];
  }))].sort((a, b) => a.localeCompare(b, 'fr', { numeric: true }));

/** GET /rapports/vue-parc : catalogue de colonnes permis + lignes filtrées et triées. */
export async function getVueParc(req: Request, res: Response, next: NextFunction) {
  try {
    const { colonnes, toutes, lignes } = await lire(req);
    const garder = <T>(o: Record<string, T>): Record<string, T> => {
      const out: Record<string, T> = {};
      for (const c of colonnes) if (o[c.key] !== undefined) out[c.key] = o[c.key];
      return out;
    };
    const sansZone = toutes.some((l) => !l.valeurs.zone);
    res.json({
      success: true,
      data: {
        colonnes: colonnes.map(({ width: _w, interne: _i, ...c }) => c),
        lignes: lignes.map((l) => ({ siteId: l.siteId, valeurs: garder(l.valeurs), alertes: garder(l.alertes) })),
        total: toutes.length,
        options: {
          region: distinct(toutes, 'region'),
          zone: [...distinct(toutes, 'zone'), ...(sansZone ? ['Sans zone'] : [])],
          prestataire: distinct(toutes, 'prestataire', true),
          energie: distinct(toutes, 'energie'),
        },
      },
    });
  } catch (err) { next(err); }
}

/** GET /rapports/vue-parc/export/:format : les mêmes lignes, dans les colonnes choisies. */
export async function exportVueParc(req: Request, res: Response, next: NextFunction) {
  try {
    const { colonnes, toutes, lignes } = await lire(req);
    const pdf = req.params.format === 'pdf';
    const cellule = (c: ColonneParc, l: LigneParc): unknown => {
      const v = l.valeurs[c.key];
      if (v == null) return '';
      if (c.type === 'booleen') return v ? 'Oui' : 'Non';
      if (c.type !== 'date') return v;
      // Jour seul. Excel reçoit une VRAIE date (triable), le PDF un texte.
      const jour = new Date(`${String(v).slice(0, 10)}T00:00:00.000Z`);
      return pdf ? jour.toLocaleDateString('fr-FR', { timeZone: 'UTC' }) : jour;
    };
    if (req.query.colonnes !== '?') {
      await auditLog(req.user!.id, 'EXPORT', 'vue_parc', undefined, { sites: lignes.length, format: req.params.format }, req);
    }
    await sendTabular(res, req.params.format, 'vue-du-parc', 'Vue du parc', [{
      name: 'Sites',
      columns: colonnes.map((c) => ({ header: c.header, key: c.key, width: c.width })),
      rows: lignes.map((l) => Object.fromEntries(colonnes.map((c) => [c.key, cellule(c, l)]))),
      retourLigne: true,
    }], `${lignes.length} site(s)${lignes.length < toutes.length ? ` sur ${toutes.length}, vue filtrée` : ''}`);
  } catch (err) { next(err); }
}
