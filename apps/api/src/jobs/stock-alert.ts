import { prisma } from '../config/database';
import { L_NIVEAU_STOCK, libelle } from '../utils/libelles';
import { notificationService } from '../services/notifications.service';
import { logger } from '../utils/logger';
import { etatsCarburant } from '../services/stockSite.service';

/**
 * Vérifie le stock de carburant de chaque site et notifie les superviseurs
 * pour les sites dont l'autonomie est critique ou faible. Émet aussi
 * l'événement stock:alert sur le namespace supervision.
 */
export async function stockAlertJob(): Promise<void> {
  const sites = await prisma.site.findMany({ where: { isActive: true } });

  // Même état que « Stock carburant » et le tableau de bord (source unique) :
  // niveau jugé sur le stock ESTIMÉ ce matin, pas sur la dernière jauge.
  const etats = await etatsCarburant(sites);

  const alertes = sites
    // Un site JAMAIS relevé est « NA » : pas de faux « VIDE » quotidien.
    .map((site) => ({ site, stock: etats.get(site.id)! }))
    .filter(({ stock }) => ['CRITIQUE', 'VIDE'].includes(stock.niveauAlerte))
    // Le texte est coupé à 250 caractères : les plus courtes autonomies d'abord.
    .sort((a, b) => (a.stock.autonomieJours ?? Infinity) - (b.stock.autonomieJours ?? Infinity)
      || a.stock.stockLitres - b.stock.stockLitres);

  // Personne n'a VU la cuve vide si le niveau est déduit de la consommation.
  const niveau = (s: (typeof alertes)[number]['stock']) =>
    libelle(L_NIVEAU_STOCK, s.niveauAlerte) + (s.estime && s.stockLitres < (s.stockConnu ?? 0) ? ', estimé' : '');

  if (!alertes.length) {
    logger.info('[stock-alert] Aucun site en alerte');
    return;
  }

  // Émission temps réel
  try {
    const { io } = require('../server') as typeof import('../server');
    io.of('/supervision').emit('stock:alert', {
      count: alertes.length,
      sites: alertes.map((a) => ({ code: a.site.code, niveau: a.stock.niveauAlerte, autonomieJours: a.stock.autonomieJours })),
    });
  } catch (e) {
    logger.warn('[stock-alert] socket émission échouée:', e);
  }

  // Notifications ciblées par région
  const parRegion = new Map<string, typeof alertes>();
  for (const a of alertes) {
    const arr = parRegion.get(a.site.region) ?? [];
    arr.push(a);
    parRegion.set(a.site.region, arr);
  }

  for (const [region, list] of parRegion) {
    await notificationService.sendToRoleInRegion('SUPERVISEUR', region, {
      type: 'STOCK_ALERT',
      title: `⛽ ${list.length} site(s) en alerte carburant - ${region}`,
      body: list.map((a) => `${a.site.nom} (${niveau(a.stock)})`).join(', ').slice(0, 250),
      data: { kind: 'stock_alert', region },
    });
  }

  logger.info(`[stock-alert] ${alertes.length} alertes envoyées`);
}
