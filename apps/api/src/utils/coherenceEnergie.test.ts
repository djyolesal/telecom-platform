import { PowerConfig, StatutGE } from '@prisma/client';
import { contradictionEnergie, roleGE, roleGroupeVerifie, roleVerifie, sansGroupeAAlimenter } from './coherenceEnergie';
import { sourcesForConfig } from './energy';

const site = (powerConfig: PowerConfig, statutGE: StatutGE, ...groupes: StatutGE[]) =>
  ({ powerConfig, statutGE, groupes: groupes.map((statut, i) => ({ numero: i + 1, statut })) });

describe('cohérence configuration / rôle du GE', () => {
  it('toute configuration a un rôle, en accord avec ses sources de relevé', () => {
    for (const c of Object.values(PowerConfig)) {
      expect(roleGE(c) !== 'PAS_DE_GE').toBe(sourcesForConfig(c).includes('GE'));
    }
  });

  it('seul « GE uniquement » est permanent ; l’hybride solaire + GE est secours', () => {
    const permanents = Object.values(PowerConfig).filter((c) => roleGE(c) === 'GE_PERMANENT');
    expect(permanents).toEqual(['GE_UNIQUEMENT']);
    expect(roleGE('HYBRIDE_GE')).toBe('GE_SECOURS');
  });

  it('déduit le rôle absent, refuse le rôle contradictoire', () => {
    expect(roleVerifie('CEET_GE')).toBe('GE_SECOURS');
    expect(roleVerifie('CEET_GE', '')).toBe('GE_SECOURS');
    expect(roleVerifie('GE_UNIQUEMENT', 'GE_PERMANENT')).toBe('GE_PERMANENT');
    expect(() => roleVerifie('CEET_GE', 'GE_PERMANENT')).toThrow(/incompatible avec « CEET \+ GE »/);
    expect(() => roleVerifie('SOLAIRE_UNIQUEMENT', 'GE_SECOURS')).toThrow(/Pas de GE/);
  });

  it('un groupe supplémentaire n’a le choix que sur un site 100 % GE', () => {
    expect(roleGroupeVerifie('GE_UNIQUEMENT', false, 'GE_SECOURS')).toBe('GE_SECOURS');
    expect(roleGroupeVerifie('GE_UNIQUEMENT', false, 'GE_PERMANENT')).toBe('GE_PERMANENT');
    expect(() => roleGroupeVerifie('GE_UNIQUEMENT', true, 'GE_SECOURS')).toThrow();
    expect(() => roleGroupeVerifie('CEET_GE', false, 'GE_PERMANENT')).toThrow();
    expect(() => roleGroupeVerifie('GE_UNIQUEMENT', false, 'PAS_DE_GE')).toThrow();
    expect(() => roleGroupeVerifie('CEET_UNIQUEMENT', true, 'GE_SECOURS')).toThrow(/ne comporte pas/);
  });

  it('classe les fiches contradictoires', () => {
    expect(contradictionEnergie(site('CEET_GE', 'GE_SECOURS', 'GE_SECOURS'))).toBeNull();
    expect(contradictionEnergie(site('CEET_GE', 'GE_SECOURS'))).toBeNull();
    expect(contradictionEnergie(site('GE_UNIQUEMENT', 'GE_PERMANENT', 'GE_PERMANENT', 'GE_SECOURS'))).toBeNull();
    expect(contradictionEnergie(site('CEET_GE', 'GE_PERMANENT', 'GE_PERMANENT'))).toBe('ROLE');
    expect(contradictionEnergie(site('CEET_GE', 'GE_SECOURS', 'GE_SECOURS', 'GE_PERMANENT'))).toBe('ROLE');
    expect(contradictionEnergie(site('SOLAIRE_UNIQUEMENT', 'PAS_DE_GE', 'GE_SECOURS'))).toBe('GE_NON_PREVU');
    expect(contradictionEnergie(site('HYBRIDE_GE', 'PAS_DE_GE'))).toBe('GE_ABSENT');
  });

  it('plus de gasoil à prévoir sans groupe, sauf si un GE provisoire est en service', () => {
    expect(sansGroupeAAlimenter(site('CEET_UNIQUEMENT', 'PAS_DE_GE'))).toBe(true);
    expect(sansGroupeAAlimenter(site('SOLAIRE_UNIQUEMENT', 'PAS_DE_GE'))).toBe(true);
    expect(sansGroupeAAlimenter(site('CEET_UNIQUEMENT', 'PAS_DE_GE', 'GE_SECOURS'))).toBe(false);
    // Groupe non enregistré sur une configuration avec GE : fiche incomplète, pas un site sans gasoil.
    expect(sansGroupeAAlimenter(site('CEET_GE', 'GE_SECOURS'))).toBe(false);
  });
});
