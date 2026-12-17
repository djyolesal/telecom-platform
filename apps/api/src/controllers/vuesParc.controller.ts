import { Request, Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../utils/AppError';
import { auditLog } from '../services/audit.service';
import { colonnesPermises, normaliserEtat } from '../services/vueParc.service';

/**
 * VUES ENREGISTRÉES de la page « Vue du parc ».
 *
 * Une vue ne contient QUE des choix d'affichage (colonnes, filtres, tri). La
 * partager ne donne donc accès à aucun site ni aucune colonne : les lignes sont
 * recalculées avec les droits de celui qui l'ouvre.
 *
 * Partagée = visible des comptes de la MÊME société (interne entre eux, chaque
 * prestataire entre eux). Seul le propriétaire modifie sa vue ; un ADMIN peut
 * aussi gérer une vue partagée, sinon celle d'un compte parti resterait figée.
 */

const MAX_VUES = 50;

const SELECT = {
  id: true, nom: true, etat: true, partagee: true, proprietaireId: true,
  proprietaire: { select: { nom: true, prenom: true } },
} as const;
type Vue = Prisma.VueParcGetPayload<{ select: typeof SELECT }>;

const modifiable = (v: { proprietaireId: string; partagee: boolean }, req: Request) =>
  v.proprietaireId === req.user!.id || (v.partagee && req.user!.role === 'ADMIN');

const sortie = (v: Vue, req: Request) => ({
  id: v.id, nom: v.nom, etat: v.etat, partagee: v.partagee,
  auteur: `${v.proprietaire.prenom} ${v.proprietaire.nom}`.trim(),
  mienne: v.proprietaireId === req.user!.id,
  modifiable: modifiable(v, req),
});

async function contexte(req: Request) {
  const me = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { prestataireId: true } });
  const prestataireId = me?.prestataireId ?? null;
  return {
    colonnes: colonnesPermises(req.user!.role, !!prestataireId),
    visibles: {
      OR: [{ proprietaireId: req.user!.id }, { partagee: true, proprietaire: { prestataireId } }],
    } satisfies Prisma.VueParcWhereInput,
  };
}

function lireNom(v: unknown): string {
  const nom = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (nom.length < 2 || nom.length > 60) throw new AppError('Nom de la vue requis (2 à 60 caractères).', 422);
  return nom;
}

/** Deux vues du même propriétaire ne portent pas le même nom (casse ignorée). */
async function verifierNom(proprietaireId: string, nom: string, sauf?: string) {
  const doublon = await prisma.vueParc.findFirst({
    where: { proprietaireId, nom: { equals: nom, mode: 'insensitive' }, ...(sauf ? { id: { not: sauf } } : {}) },
    select: { nom: true },
  });
  if (doublon) throw new AppError(`Une vue « ${doublon.nom} » existe déjà : choisissez un autre nom ou mettez-la à jour.`, 409);
}

/** Vue visible ET modifiable par le compte ; une vue privée d'autrui est « introuvable ». */
async function trouverModifiable(req: Request, visibles: Prisma.VueParcWhereInput) {
  const v = await prisma.vueParc.findFirst({ where: { AND: [{ id: req.params.id }, visibles] }, select: SELECT });
  if (!v) throw new AppError('Vue introuvable : elle a pu être supprimée.', 404);
  if (!modifiable(v, req)) throw new AppError('Seul son auteur peut modifier cette vue. Enregistrez-la sous un autre nom.', 403);
  return v;
}

export async function listVues(req: Request, res: Response, next: NextFunction) {
  try {
    const { visibles } = await contexte(req);
    const vues = await prisma.vueParc.findMany({ where: visibles, select: SELECT });
    vues.sort((a, b) => a.nom.localeCompare(b.nom, 'fr', { numeric: true }));
    res.json({ success: true, data: vues.map((v) => sortie(v, req)) });
  } catch (err) { next(err); }
}

export async function createVue(req: Request, res: Response, next: NextFunction) {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const moi = req.user!.id;
    const nom = lireNom(b.nom);
    const { colonnes } = await contexte(req);
    const etat = normaliserEtat(b.etat, colonnes);
    if (!etat.cols) throw new AppError('Choisissez au moins une colonne avant d\'enregistrer la vue.', 422);
    await verifierNom(moi, nom);
    if (await prisma.vueParc.count({ where: { proprietaireId: moi } }) >= MAX_VUES) {
      throw new AppError(`${MAX_VUES} vues enregistrées au maximum : supprimez-en une.`, 422);
    }
    const v = await prisma.vueParc.create({
      data: { nom, etat: { ...etat }, partagee: b.partagee === true, proprietaireId: moi }, select: SELECT,
    });
    await auditLog(moi, 'CREATE', 'vues_parc', v.id, { nom, partagee: v.partagee }, req);
    res.status(201).json({ success: true, data: sortie(v, req) });
  } catch (err) { next(err); }
}

/** Renomme, partage ou remplace les choix d'une vue : seuls les champs envoyés changent. */
export async function updateVue(req: Request, res: Response, next: NextFunction) {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const { colonnes, visibles } = await contexte(req);
    const avant = await trouverModifiable(req, visibles);
    const data: Prisma.VueParcUpdateInput = {};
    if (b.nom !== undefined) {
      const nom = lireNom(b.nom);
      await verifierNom(avant.proprietaireId, nom, avant.id);
      data.nom = nom;
    }
    if (typeof b.partagee === 'boolean') data.partagee = b.partagee;
    if (b.etat !== undefined) {
      const etat = normaliserEtat(b.etat, colonnes);
      if (!etat.cols) throw new AppError('Choisissez au moins une colonne avant d\'enregistrer la vue.', 422);
      data.etat = { ...etat };
    }
    const v = await prisma.vueParc.update({ where: { id: avant.id }, data, select: SELECT });
    await auditLog(req.user!.id, 'UPDATE', 'vues_parc', v.id, {
      before: { nom: avant.nom, partagee: avant.partagee }, after: { nom: v.nom, partagee: v.partagee }, contenu: b.etat !== undefined,
    }, req);
    res.json({ success: true, data: sortie(v, req) });
  } catch (err) { next(err); }
}

export async function deleteVue(req: Request, res: Response, next: NextFunction) {
  try {
    const { visibles } = await contexte(req);
    const v = await trouverModifiable(req, visibles);
    await prisma.vueParc.delete({ where: { id: v.id } });
    await auditLog(req.user!.id, 'DELETE', 'vues_parc', v.id, { nom: v.nom, partagee: v.partagee }, req);
    res.json({ success: true });
  } catch (err) { next(err); }
}
