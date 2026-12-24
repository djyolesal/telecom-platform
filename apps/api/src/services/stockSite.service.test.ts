import { etatCarburant } from './stockSite.service';

jest.mock('../config/database', () => ({ prisma: {} }));

const site = { statutGE: 'GE_SECOURS', puissanceGEkva: 20 };
const le = new Date('2026-11-27T10:00:00Z');

describe('etatCarburant', () => {
  it('autonomie et niveau viennent du stock estimé, le stock connu reste lisible', () => {
    const e = etatCarburant(site, 1000, le, { stockActuel: 250, autonomieJours: 5, fondCuve: 69, niveauCuve: null });
    expect(e).toMatchObject({ stockLitres: 250, stockConnu: 1000, autonomieJours: 5, niveauAlerte: 'CRITIQUE', estime: true, dateStock: le });
  });
  it('cuve sans doute vidée depuis la mesure : vide, autonomie 0', () => {
    expect(etatCarburant(site, 1000, le, { stockActuel: 0, autonomieJours: 0, fondCuve: 69, niveauCuve: null }))
      .toMatchObject({ stockLitres: 0, stockConnu: 1000, autonomieJours: 0, niveauAlerte: 'VIDE' });
  });
  it('au robinet ou en dessous : vide pour le groupe, même s\'il reste 280 L', () => {
    expect(etatCarburant(site, 1000, le, { stockActuel: 280, autonomieJours: 0, fondCuve: 280, niveauCuve: 'SOUS_ROBINET' }))
      .toMatchObject({ stockLitres: 280, niveauAlerte: 'VIDE', fondCuve: 280 });
  });
  it('sous la réserve : critique, même au-dessus de 300 L et avec une longue autonomie', () => {
    const p = { stockActuel: 350, autonomieJours: 40, fondCuve: 280 };
    expect(etatCarburant(site, 1000, le, { ...p, niveauCuve: 'SOUS_RESERVE' }))
      .toMatchObject({ niveauAlerte: 'CRITIQUE', niveauCuve: 'SOUS_RESERVE' });
    expect(etatCarburant(site, 1000, le, { ...p, niveauCuve: null }).niveauAlerte).toBe('FAIBLE');
  });
  it('sans prévision : dernier stock connu, aucune autonomie inventée', () => {
    expect(etatCarburant(site, 1000, le, null))
      .toMatchObject({ stockLitres: 1000, stockConnu: 1000, autonomieJours: null, niveauAlerte: 'OK', estime: false });
  });
  it('jamais mesuré : ni vide ni alerte', () => {
    expect(etatCarburant(site, null, null, null))
      .toMatchObject({ mesure: false, stockConnu: null, autonomieJours: null, niveauAlerte: 'NA', estime: false });
  });
});
