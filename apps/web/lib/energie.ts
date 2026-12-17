import { STATUTS_GE } from './constants';

/**
 * Miroir de `apps/api/src/utils/coherenceEnergie.ts` : la configuration énergie
 * détermine le rôle du GE. On ne choisit donc que la configuration ; le serveur
 * refuse toute combinaison contradictoire.
 */
const ENERGIE: Record<string, { role: string; explication: string }> = {
  GE_UNIQUEMENT: { role: 'GE_PERMANENT', explication: 'Pas de réseau ni de solaire : le groupe alimente le site en continu.' },
  CEET_GE: { role: 'GE_SECOURS', explication: 'La CEET alimente le site, le groupe prend le relais pendant les coupures.' },
  HYBRIDE_CEET_GE: { role: 'GE_SECOURS', explication: 'CEET + solaire, le groupe prend le relais.' },
  HYBRIDE_GE: { role: 'GE_SECOURS', explication: 'Solaire + groupe, sans CEET : le solaire produit, le groupe prend le relais.' },
  CEET_UNIQUEMENT: { role: 'PAS_DE_GE', explication: 'Réseau CEET seul, aucun groupe sur le site.' },
  SOLAIRE_UNIQUEMENT: { role: 'PAS_DE_GE', explication: 'Solaire seul, aucun groupe sur le site.' },
};

export const roleGE = (config: string): string => ENERGIE[config]?.role ?? 'GE_SECOURS';
export const explicationEnergie = (config: string): string => ENERGIE[config]?.explication ?? '';
export const libelleRoleGE = (role: string): string => STATUTS_GE.find((s) => s.value === role)?.label ?? role;

/** Rôles possibles d'un groupe SUPPLÉMENTAIRE (n°2, 3…) : un vrai choix seulement si le site est 100 % GE. */
export const rolesSupplementaires = (config: string) =>
  STATUTS_GE.filter((s) => (config === 'GE_UNIQUEMENT' ? s.value !== 'PAS_DE_GE' : s.value === roleGE(config)));
