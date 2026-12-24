/**
 * Arrêt propre du serveur.
 *
 * L'ordre fait tout : on ferme d'abord les ENTRÉES (plus de nouvelle requête,
 * plus de travail planifié), on laisse finir ce qui est en cours, et seulement
 * ensuite on ferme les RESSOURCES (base, cache). L'ordre inverse, en place
 * jusqu'ici, retirait la base sous les pieds des saisies en cours, qui
 * échouaient à chaque mise à jour.
 *
 * Le délai est un plafond dur : un export interminable ou une ressource qui ne
 * se ferme pas ne doit pas retenir le processus jusqu'à ce que Docker le tue.
 */

export interface Etape { nom: string; fermer: () => Promise<unknown> | unknown }

export interface PlanArret {
  /** Fermées ensemble, et attendues : elles se terminent avec la dernière requête en cours. */
  entrees: Etape[];
  /** Fermées une à une, une fois les entrées closes. */
  ressources: Etape[];
  /** Plafond global, en millisecondes. */
  delaiMs: number;
  /** Signale une étape en échec, sans interrompre la suite. */
  surErreur?: (nom: string, erreur: unknown) => void;
}

/** Rend `true` si tout s'est fermé dans le délai, `false` si le plafond a coupé court. */
export async function arreterProprement(plan: PlanArret): Promise<boolean> {
  const fermer = async (e: Etape) => {
    try { await e.fermer(); } catch (err) { plan.surErreur?.(e.nom, err); }
  };
  const deroule = (async () => {
    await Promise.all(plan.entrees.map(fermer));
    for (const r of plan.ressources) await fermer(r);
    return true;
  })();

  let minuterie: NodeJS.Timeout | undefined;
  const plafond = new Promise<boolean>((resolve) => { minuterie = setTimeout(() => resolve(false), plan.delaiMs); });
  try {
    return await Promise.race([deroule, plafond]);
  } finally {
    clearTimeout(minuterie);
  }
}
