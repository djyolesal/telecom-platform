import { prisma } from '../config/database';
import { mediane } from '../utils/mediane';
import { geParams } from './settings.service';
import { heuresJourMesurees, idsGroupes, rangEnergie, ReleveConsoLite, secouruCEET, theoriqueSite } from './replenishment.service';
import { mouvementsSignesParSite } from './mouvementsCarburant.service';
import { visitesCuve } from './bilanCuve.service';
import { PointStock } from './stockCourant.service';
import { EssaiPrevision, essaisPrevisionSite } from './precisionPrevisions.service';

const DAY = 86_400_000;
const jour = (d: Date) => d.toISOString().slice(0, 10);

export type EssaiSite = EssaiPrevision & { site: { id: string; nom: string; region: string; groupes: { id: string }[] }; rang: number };

/**
 * Prévisions rejouées sur [depuis, jusqua) pour tout le parc (LECTURE SEULE),
 * partagées par les scripts de mesure. À appeler après `loadSettings()` : sans
 * les réglages de l'administration, on mesurerait le calcul par défaut.
 */
export async function chargerEssais(depuis: Date, jusqua: Date): Promise<EssaiSite[]> {
  // 120 j d'historique pour l'estimation + 45 j pour la visite précédente.
  const lecture = new Date(depuis.getTime() - 170 * DAY);

  const sites = await prisma.site.findMany({
    where: { isActive: true },
    select: {
      id: true, nom: true, region: true, cuveVolumeLitres: true, powerConfig: true, statutGE: true, puissanceGEkva: true,
      groupes: { where: { isActive: true }, select: { id: true, puissanceKva: true, statut: true } },
    },
    orderBy: { nom: 'asc' },
  });
  const ids = sites.map((s) => s.id);
  const [releves, depots, mouvements] = await Promise.all([
    prisma.releveEnergie.findMany({
      where: { siteId: { in: ids }, source: 'GE', dateReleve: { gte: lecture, lt: jusqua } },
      select: { siteId: true, groupeId: true, dateReleve: true, gasoilConsommeLitres: true, volumeGasoilLitres: true, heuresFonctGE: true, indexHeuresGE: true },
      orderBy: { dateReleve: 'asc' },
    }),
    prisma.depotage.findMany({
      where: { siteId: { in: ids }, dateDepotage: { gte: lecture, lt: jusqua } },
      select: { siteId: true, dateDepotage: true, volumeLitres: true },
    }),
    mouvementsSignesParSite(ids, lecture),
  ]);

  const num = (v: unknown) => (v == null ? null : Number(v));
  const parSite = new Map<string, { lite: ReleveConsoLite[]; jauges: { date: Date; litres: number }[] }>();
  for (const s of sites) parSite.set(s.id, { lite: [], jauges: [] });
  for (const r of releves) {
    const e = parSite.get(r.siteId)!;
    e.lite.push({ date: r.dateReleve, groupeId: r.groupeId, conso: num(r.gasoilConsommeLitres), heures: num(r.heuresFonctGE), index: num(r.indexHeuresGE) });
    if (r.volumeGasoilLitres != null) e.jauges.push({ date: r.dateReleve, litres: Number(r.volumeGasoilLitres) });
  }
  const evenements = new Map<string, PointStock[]>();
  for (const x of depots) {
    const arr = evenements.get(x.siteId) ?? [];
    arr.push({ date: x.dateDepotage, litres: Number(x.volumeLitres) });
    evenements.set(x.siteId, arr);
  }
  for (const [k, v] of mouvements) evenements.set(k, [...(evenements.get(k) ?? []), ...v]);

  // Médiane régionale des heures de marche, à la date demandée (mise en cache par jour).
  const secourus = sites.filter(secouruCEET);
  const cache = new Map<string, number | null>();
  const heuresRegionAu = (region: string, dt: Date) => {
    const cle = `${region}|${jour(dt)}`;
    if (!cache.has(cle)) {
      const debut = dt.getTime() - 120 * DAY;
      const hs: number[] = [];
      for (const s of secourus) {
        if (s.region !== region) continue;
        const lite = parSite.get(s.id)!.lite.filter((r) => r.date.getTime() >= debut && r.date <= dt);
        const h = heuresJourMesurees(lite, idsGroupes(s));
        if (h != null) hs.push(h);
      }
      cache.set(cle, mediane(hs));
    }
    return cache.get(cle)!;
  };

  const gp = geParams();
  const tous: EssaiSite[] = [];
  for (const s of sites) {
    const e = parSite.get(s.id)!;
    const theo = theoriqueSite(s, gp);
    if (!(theo.consoTheoriqueJour > 0) && !e.lite.some((r) => r.conso)) continue; // pas de GE : hors réappro
    const essais = essaisPrevisionSite({
      visites: visitesCuve(e.jauges, s.cuveVolumeLitres != null ? Number(s.cuveVolumeLitres) : null),
      releves: e.lite, evenements: evenements.get(s.id) ?? [], theorique: theo, groupesActifs: idsGroupes(s),
      heuresRegionAu: (dt) => (secouruCEET(s) ? heuresRegionAu(s.region, dt) : null),
    }, depuis, jusqua);
    const rang = rangEnergie(s.powerConfig, s.statutGE);
    for (const x of essais) tous.push({ ...x, site: s, rang });
  }
  return tous;
}
