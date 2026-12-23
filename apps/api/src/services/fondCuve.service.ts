import { prisma } from '../config/database';
import { ConfigCuve, litresPourHauteur } from '../utils/cuve';
import { cuveEffective, SELECT_CUVE_SITE } from './cuve.service';
import { mediane } from './replenishment.service';

/**
 * FOND DE CUVE : le robinet de sortie est à environ 7 cm du fond (exploitant,
 * 23/12/2026). En dessous, le gasoil ne coule presque plus et vient avec des
 * dépôts : il est dans la cuve, mais pas pour le groupe. Le même nombre de
 * centimètres ne fait pas les mêmes litres d'une cuve à l'autre : on part donc
 * toujours d'une HAUTEUR, convertie avec le barème de chaque cuve.
 */
export const HAUTEUR_ROBINET_CM = 7;

export interface CuveSite { id: string; capacite: number | null; config: ConfigCuve }
export interface NiveauCuve { litres: number; estime: boolean }

/**
 * Litres contenus sous `hauteurCm` dans la cuve de chaque site (fonction pure).
 * Cuve sans barème ni dimensions : la part de la capacité que cette hauteur
 * représente, en médiane, dans les cuves calculables du parc. Un site qu'on ne
 * peut pas même estimer est absent du résultat.
 */
export function litresSousHauteur(cuves: CuveSite[], hauteurCm: number): Map<string, NiveauCuve> {
  const out = new Map<string, NiveauCuve>();
  const parts: number[] = [];
  for (const c of cuves) {
    const litres = litresPourHauteur(c.config, hauteurCm);
    if (litres == null) continue;
    out.set(c.id, { litres, estime: false });
    if (c.capacite != null && c.capacite > 0) parts.push(litres / c.capacite);
  }
  const part = mediane(parts);
  if (part == null) return out;
  for (const c of cuves) {
    if (out.has(c.id) || c.capacite == null || c.capacite <= 0) continue;
    out.set(c.id, { litres: Math.round(part * c.capacite * 10) / 10, estime: true });
  }
  return out;
}

/** Autonomie sur le gasoil UTILISABLE : ce qui dépasse le robinet. Null si le groupe est à l'arrêt. */
export function autonomieUtile(stock: number, fond: number, consoJour: number): number | null {
  const utile = Math.max(0, stock - fond);
  if (utile <= 0) return 0;
  return consoJour > 0 ? utile / consoJour : null;
}

export async function chargerCuves(): Promise<CuveSite[]> {
  const sites = await prisma.site.findMany({ where: { isActive: true }, select: { id: true, cuveVolumeLitres: true, ...SELECT_CUVE_SITE } });
  return sites.map((s) => ({
    id: s.id,
    capacite: s.cuveVolumeLitres != null ? Number(s.cuveVolumeLitres) : null,
    config: cuveEffective(s).config,
  }));
}
