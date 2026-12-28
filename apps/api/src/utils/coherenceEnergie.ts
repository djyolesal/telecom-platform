import { PowerConfig, StatutGE } from '@prisma/client';
import { AppError } from './AppError';
import { libellePowerConfig, libelleStatutGE } from './energy';

/**
 * COHÉRENCE configuration d'énergie / rôle du groupe électrogène.
 *
 * Les deux champs se saisissaient indépendamment : un site « CEET + GE » pouvait
 * porter un « GE permanent », un site solaire un « GE de secours ». Or la
 * configuration DÉTERMINE le rôle : elle est la seule chose à choisir, le rôle
 * s'en déduit. Une seule table, ici, pour la fiche, l'import, la pose d'un
 * groupe et le contrôle des fiches existantes.
 *
 * HYBRIDE_GE (solaire + GE) = SECOURS : décision exploitant du 01/10/2026, la
 * même que sur la fiche de validation (le solaire produit, le GE relaie).
 */
const ROLE_PAR_CONFIG: Record<PowerConfig, StatutGE> = {
  GE_UNIQUEMENT: 'GE_PERMANENT',
  CEET_GE: 'GE_SECOURS',
  HYBRIDE_CEET_GE: 'GE_SECOURS',
  HYBRIDE_GE: 'GE_SECOURS',
  CEET_UNIQUEMENT: 'PAS_DE_GE',
  SOLAIRE_UNIQUEMENT: 'PAS_DE_GE',
};

/** Rôle du GE principal qu'impose la configuration. */
export const roleGE = (config: PowerConfig): StatutGE => ROLE_PAR_CONFIG[config];

/**
 * Rôles possibles d'un groupe donné. Le groupe principal suit la configuration ;
 * un groupe SUPPLÉMENTAIRE n'a de choix que sur un site 100 % GE, où il peut
 * alterner avec le premier (permanent) ou lui servir de secours.
 */
export function rolesPossibles(config: PowerConfig, principal: boolean): StatutGE[] {
  const role = roleGE(config);
  if (role === 'PAS_DE_GE') return [];
  if (config === 'GE_UNIQUEMENT' && !principal) return ['GE_PERMANENT', 'GE_SECOURS'];
  return [role];
}

/**
 * Rôle à enregistrer. Absent = déduit. Fourni et contradictoire = REFUSÉ, jamais
 * corrigé en silence : c'est peut-être la configuration qui est fausse, et elle
 * décide des tâches contractuelles du site.
 */
export function roleVerifie(config: PowerConfig, fourni?: string | null): StatutGE {
  const attendu = roleGE(config);
  if (fourni && fourni !== attendu) {
    throw new AppError(
      `« ${libelleStatutGE(fourni)} » est incompatible avec « ${libellePowerConfig(config)} » (attendu : ${libelleStatutGE(attendu)}). Corrigez la configuration énergie ou le rôle du GE.`,
      422,
    );
  }
  return attendu;
}

/** Idem pour un groupe de la liste du site (n°1, n°2…). */
export function roleGroupeVerifie(config: PowerConfig, principal: boolean, fourni?: string | null): StatutGE {
  const possibles = rolesPossibles(config, principal);
  if (!possibles.length) {
    throw new AppError(`La configuration « ${libellePowerConfig(config)} » ne comporte pas de groupe électrogène : changez la configuration ou retirez le groupe.`, 422);
  }
  if (!fourni) return principal || possibles.length === 1 ? possibles[0] : 'GE_SECOURS';
  if (!possibles.includes(fourni as StatutGE)) {
    throw new AppError(
      `Un « ${libelleStatutGE(fourni)} » est incompatible avec « ${libellePowerConfig(config)} » (attendu : ${possibles.map(libelleStatutGE).join(' ou ')}).`,
      422,
    );
  }
  return fourni as StatutGE;
}

/**
 * Rôle d'un groupe qu'on POSE sur un site (ou qu'on met au dépôt : config null).
 * Jamais bloquant : un GE provisoire sur un site solaire en panne est réel, et
 * refuser empêcherait le technicien de clôturer. Il est posé en secours, et le
 * site remonte dans le contrôle de cohérence.
 */
export function roleAPoser(config: PowerConfig | null, souhaite?: string | null): StatutGE {
  const possibles = config ? rolesPossibles(config, false) : (['GE_SECOURS', 'GE_PERMANENT'] as StatutGE[]);
  if (souhaite && possibles.includes(souhaite as StatutGE)) return souhaite as StatutGE;
  return possibles[0] ?? 'GE_SECOURS';
}

/**
 * - ROLE : il y a bien un GE des deux côtés, seul son rôle est faux ;
 * - GE_NON_PREVU : un GE est déclaré alors que la configuration n'en a pas ;
 * - GE_ABSENT : la configuration prévoit un GE, la fiche dit « Pas de GE ».
 */
export type TypeContradiction = 'ROLE' | 'GE_NON_PREVU' | 'GE_ABSENT';

export interface SiteEnergie {
  powerConfig: PowerConfig;
  statutGE: StatutGE;
  /** Groupes ACTIFS du site. */
  groupes: { numero: number; statut: StatutGE }[];
}

export function contradictionEnergie(s: SiteEnergie): TypeContradiction | null {
  const attendu = roleGE(s.powerConfig);
  if (attendu === 'PAS_DE_GE') return s.statutGE !== 'PAS_DE_GE' || s.groupes.length ? 'GE_NON_PREVU' : null;
  if (s.statutGE === 'PAS_DE_GE') return 'GE_ABSENT';
  if (s.statutGE !== attendu) return 'ROLE';
  const premier = Math.min(...s.groupes.map((g) => g.numero));
  return s.groupes.some((g) => !rolesPossibles(s.powerConfig, g.numero === premier).includes(g.statut)) ? 'ROLE' : null;
}

/**
 * Site sans aucun groupe à alimenter : la configuration n'en prévoit pas ET
 * aucun n'est en service. Les deux conditions comptent : un GE provisoire posé
 * sur un site « CEET uniquement » brûle du gasoil et doit rester livré.
 */
export const sansGroupeAAlimenter = (s: { powerConfig: PowerConfig; groupes: readonly unknown[] }): boolean =>
  roleGE(s.powerConfig) === 'PAS_DE_GE' && s.groupes.length === 0;
