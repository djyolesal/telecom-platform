import { Request, Response } from 'express';
import { deleteBonLivraison, updateBonLivraison } from './carburantLogistique.controller';

/**
 * Corriger ou retirer un bon de livraison erroné : annuler (motif, pilotage) ou supprimer
 * (administrateur), jamais quand des litres dépendent de lui. Prisma simulé.
 */

jest.mock('../config/database', () => {
  const delegues: Record<string, Record<string, jest.Mock>> = {};
  const prisma: Record<string, unknown> = new Proxy({} as Record<string, unknown>, {
    get(_c, prop: string) {
      if (prop === '$transaction') return (f: (tx: unknown) => unknown) => f(prisma);
      delegues[prop] ??= {
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null), count: jest.fn().mockResolvedValue(0),
        aggregate: jest.fn().mockResolvedValue({ _sum: {} }),
        create: jest.fn().mockResolvedValue({}), delete: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'bl1', ...data })),
      };
      return delegues[prop];
    },
  });
  return { prisma };
});
jest.mock('../server', () => ({ io: { emit: jest.fn(), to: jest.fn().mockReturnValue({ emit: jest.fn() }) } }));
jest.mock('../services/audit.service', () => ({ auditLog: jest.fn().mockResolvedValue(undefined) }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma } = require('../config/database') as { prisma: Record<string, Record<string, jest.Mock>> };
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { auditLog } = require('../services/audit.service') as { auditLog: jest.Mock };

const BL = {
  id: 'bl1', numeroBL: 'BL-1', bonCommandeId: 'bc1', mois: 12, annee: 2026, immatriculation: 'TG-1', vehiculeId: null,
  transporteurId: null, volumeChargeLitres: 15000, dateChargement: new Date('2026-12-20'), statut: 'CHARGE',
  isBrouillon: false, dateCloture: null as Date | null, resteReportLitres: null as number | null, observations: null,
  numeroClient: 'CLI-1', lignes: [],
};

const commandes: Record<string, object> = {
  bc1: { numero: 'BC-1', statut: 'OUVERT', numeroClient: 'CLI-1' },
  bc2: { numero: 'BC-2', statut: 'OUVERT', annee: 2026, numeroClient: 'CLI-2', volumesMensuels: [{ mois: 11 }, { mois: 12 }] },
  t3: { numero: 'BC-T3', statut: 'OUVERT', annee: 2026, numeroClient: null, volumesMensuels: [{ mois: 9 }] },
  clos: { numero: 'BC-CLOS', statut: 'CLOTURE', annee: 2026, numeroClient: null, volumesMensuels: [{ mois: 12 }] },
};

async function lancer(
  f: typeof updateBonLivraison,
  { role = 'ADMIN', body = {}, bl = {}, depotages = 0, reports = 0, capacite }:
  { role?: string; body?: object; bl?: Partial<Omit<typeof BL, 'vehiculeId'>> & { vehiculeId?: string }; depotages?: number; reports?: number; capacite?: number } = {}
) {
  prisma.bonLivraison.findUnique.mockResolvedValue({ ...BL, ...bl });
  prisma.bonLivraison.update.mockImplementation(({ data }: { data: object }) => {
    prisma.bonLivraison.findUnique.mockResolvedValue({ ...BL, ...bl, ...data });
    return Promise.resolve({ ...BL, ...bl, ...data });
  });
  prisma.bonLivraison.count.mockResolvedValue(reports);
  prisma.depotage.count.mockResolvedValue(depotages);
  prisma.vehicule.findUnique.mockResolvedValue(capacite ? { id: 'v1', capaciteCiterneLitres: capacite } : null);
  prisma.bonCommande.findUnique.mockImplementation(({ where }: { where: { id: string } }) => Promise.resolve(commandes[where.id] ?? null));
  prisma.user.findUnique.mockResolvedValue({ id: 'u1', prestataireId: null });
  const next = jest.fn();
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;
  await f({ params: { id: 'bl1' }, body, user: { id: 'u1', role } } as unknown as Request, res, next);
  return next.mock.calls[0]?.[0] as { statusCode: number; message: string } | undefined;
}
const annuler = { statut: 'ANNULE', motifAnnulation: 'Saisi en double' };

beforeEach(() => jest.clearAllMocks());

describe('annuler un bon de livraison', () => {
  it('le manager annule avec un motif, gardé dans les observations et au journal', async () => {
    expect(await lancer(updateBonLivraison, { role: 'MANAGER', body: annuler })).toBeUndefined();
    expect(prisma.bonLivraison.update.mock.calls[0][0].data).toEqual({ statut: 'ANNULE', observations: '[ANNULÉ] Saisi en double' });
    expect(auditLog.mock.calls[0][4]).toMatchObject({ annulation: 'Saisi en double' });
  });

  it('refuse sans motif, avec des dépotages, ou avec un report reçu', async () => {
    expect((await lancer(updateBonLivraison, { body: { statut: 'ANNULE' } }))?.statusCode).toBe(400);
    expect((await lancer(updateBonLivraison, { body: annuler, depotages: 2 }))?.statusCode).toBe(409);
    expect((await lancer(updateBonLivraison, { body: annuler, reports: 1 }))?.statusCode).toBe(409);
    expect(prisma.bonLivraison.update).not.toHaveBeenCalled();
  });

  it('un volume saisi au-delà de la citerne n\'empêche pas d\'annuler', async () => {
    expect(await lancer(updateBonLivraison, { body: annuler, bl: { vehiculeId: 'v1', volumeChargeLitres: 150000 }, capacite: 15000 })).toBeUndefined();
  });
});

describe('supprimer un bon de livraison', () => {
  it('l\'administrateur supprime, le contenu du bon part au journal', async () => {
    expect(await lancer(deleteBonLivraison)).toBeUndefined();
    expect(prisma.bonLivraison.delete).toHaveBeenCalledTimes(1);
    expect(auditLog.mock.calls[0][4]).toMatchObject({ numeroBL: 'BL-1', volumeChargeLitres: 15000 });
  });

  it('le manager ne supprime qu\'un brouillon', async () => {
    expect((await lancer(deleteBonLivraison, { role: 'MANAGER' }))?.statusCode).toBe(403);
    expect(await lancer(deleteBonLivraison, { role: 'MANAGER', bl: { isBrouillon: true } })).toBeUndefined();
  });

  it('refuse avec des dépotages ou un reste reporté sur un autre camion', async () => {
    expect((await lancer(deleteBonLivraison, { depotages: 1 }))?.statusCode).toBe(409);
    expect((await lancer(deleteBonLivraison, { bl: { dateCloture: new Date(), resteReportLitres: 800 } }))?.statusCode).toBe(409);
    expect(prisma.bonLivraison.delete).not.toHaveBeenCalled();
  });
});

describe('changer le bon de commande d\'un BL', () => {
  const vers = (bonCommandeId: string, plus = {}) => ({ body: { bonCommandeId, ...plus } });

  it('déplace le BL, même déjà livré, et trace l\'ancien et le nouveau numéro', async () => {
    expect(await lancer(updateBonLivraison, { role: 'MANAGER', depotages: 3, ...vers('bc2') })).toBeUndefined();
    expect(prisma.bonLivraison.update.mock.calls[0][0].data).toMatchObject({ bonCommande: { connect: { id: 'bc2' } }, annee: 2026, numeroClient: 'CLI-2' });
    expect(auditLog.mock.calls[0][4]).toMatchObject({ bonCommande: { de: 'BC-1', vers: 'BC-2' } });
  });

  it('refuse un BC clos, au départ comme à l\'arrivée, et le transporteur', async () => {
    expect((await lancer(updateBonLivraison, vers('clos')))?.statusCode).toBe(409);
    expect((await lancer(updateBonLivraison, { ...vers('bc2'), bl: { bonCommandeId: 'clos' } }))?.statusCode).toBe(409);
    expect((await lancer(updateBonLivraison, { ...vers('bc2'), role: 'TRANSPORTEUR' }))?.statusCode).toBe(403);
    expect(prisma.bonLivraison.update).not.toHaveBeenCalled();
  });

  it('exige un mois prévu par la commande choisie', async () => {
    expect((await lancer(updateBonLivraison, vers('t3')))?.statusCode).toBe(400);
    expect(await lancer(updateBonLivraison, vers('t3', { mois: 9 }))).toBeUndefined();
  });
});
