import 'dotenv/config';
import express from 'express';
import http from 'http';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import morgan from 'morgan';
import { Server as SocketIOServer } from 'socket.io';
import swaggerUi from 'swagger-ui-express';
import swaggerJsdoc from 'swagger-jsdoc';

import { env } from './config/env';
import { prisma } from './config/database';
import { redisClient } from './config/redis';
import { ensureBucket } from './config/minio';
import { metricsMiddleware, metricsHandler } from './config/metrics';
import { setupSocketIO } from './sockets';
import { setupCronJobs, arreterCronJobs } from './jobs/scheduler';
import { loadSettings } from './services/settings.service';
import { loadTacheOverrides } from './services/tachesPreventives.service';
import { fermerConsole } from './services/consoleSql.service';
import { router } from './routes';
import { errorHandler } from './middlewares/errorHandler';
import { logger } from './utils/logger';
import { arreterProprement } from './utils/arret';

const app = express();
const httpServer = http.createServer(app);

// ── Socket.IO ────────────────────────────────────────────────
export const io = new SocketIOServer(httpServer, {
  cors: { origin: env.CORS_ORIGIN, credentials: true },
  transports: ['websocket', 'polling'],
});
setupSocketIO(io);

// ── Middlewares ───────────────────────────────────────────────
// Derrière nginx : sans cela `req.ip` vaut l'IP du conteneur proxy pour TOUTES
// les requêtes → le plafond anti-bruteforce devient global (61 tentatives
// bloquent la plateforme entière) et le journal d'audit perd l'IP réelle.
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false }));
// `Content-Disposition` exposé : c'est le SERVEUR qui nomme les documents
// (rapport, fiche), et le navigateur doit pouvoir lire ce nom - sinon le
// portail doit le recalculer de son côté, et les deux finissent par diverger.
app.use(cors({ origin: env.CORS_ORIGIN, credentials: true, exposedHeaders: ['Content-Disposition'] }));
app.use(compression());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
// `combined` journalise l'URL complète : on masque le jeton de fichier signé
// (?t=<exp>.<hmac>) — une capacité de lecture valable 24 h ne doit pas traîner
// en clair dans les logs applicatifs (ni l'access_log nginx, à masquer côté infra).
morgan.token('url', (req) => (req as { originalUrl?: string; url?: string }).originalUrl?.replace(/([?&]t=)[^&\s"]+/g, '$1***') ?? '');
app.use(morgan('combined', { stream: { write: (msg) => logger.info(msg.trim()) } }));
app.use(metricsMiddleware);

// ── Métriques Prometheus ──────────────────────────────────────
// Scrapées par Prometheus DANS le réseau Docker interne, jamais depuis Internet.
// Une requête publique passe forcément par nginx, qui pose `X-Forwarded-For` :
// Prometheus, lui, interroge l'API en direct. nginx refuse déjà /api/metrics ;
// ce contrôle tient même si sa configuration change. Si METRICS_TOKEN est
// défini, il est exigé en plus.
app.get('/metrics', (req, res) => {
  if (req.headers['x-forwarded-for']) return res.status(404).end();
  const token = env.METRICS_TOKEN;
  if (token && req.header('Authorization') !== `Bearer ${token}`) {
    return res.status(401).end();
  }
  return metricsHandler(req, res);
});

// ── Swagger ───────────────────────────────────────────────────
const swaggerOptions = {
  definition: {
    openapi: '3.0.0',
    info: { title: 'Telecom API', version: '1.0.0', description: 'API Plateforme Gestion Télécom & Énergie' },
    servers: [{ url: '/api/v1' }],
    components: {
      securitySchemes: {
        BearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
    },
    security: [{ BearerAuth: [] }],
  },
  apis: ['./src/routes/*.ts'],
};
// Documentation d'API : exposée hors production uniquement (ne pas divulguer la
// surface d'API en prod).
if (env.NODE_ENV !== 'production') {
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerJsdoc(swaggerOptions)));
}

// ── Health check ──────────────────────────────────────────────
// La version vient de package.json (figée à l'image Docker) : un simple
// `curl /api/v1/health` dit ce qui tourne réellement en production.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { version: versionApi } = require('../package.json') as { version: string };
app.get('/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    await redisClient.ping();
    res.json({ status: 'ok', timestamp: new Date().toISOString(), version: versionApi });
  } catch (err) {
    // Route publique : le détail (hôte, port, utilisateur de la base) reste
    // dans le journal du serveur.
    logger.error('[health] service indisponible', err);
    res.status(503).json({ status: 'error', message: 'Service indisponible' });
  }
});

// ── Routes API ────────────────────────────────────────────────
app.use('/v1', router);

// ── Error handler ─────────────────────────────────────────────
app.use(errorHandler);

// ── Démarrage ─────────────────────────────────────────────────
async function bootstrap() {
  try {
    await prisma.$connect();
    logger.info('✅ PostgreSQL connecté');

    await loadSettings();
    logger.info('✅ Paramètres système chargés');

    await loadTacheOverrides();
    logger.info('✅ Surcharges tâches préventives chargées');

    await redisClient.connect();
    logger.info('✅ Redis connecté');

    await ensureBucket();
    logger.info('✅ Bucket MinIO prêt');

    setupCronJobs();
    logger.info('✅ Cron jobs démarrés');

    // État du push FCM visible dès le boot (au lieu du premier envoi).
    (await import('./services/notifications.service')).verifierConfigFcm();

    httpServer.listen(env.PORT, () => {
      logger.info(`✅ API démarrée sur le port ${env.PORT}`);
      logger.info(`📚 Swagger : http://localhost:${env.PORT}/docs`);
    });
  } catch (err) {
    logger.error('❌ Erreur démarrage:', err);
    process.exit(1);
  }
}

// ── Arrêt propre ──────────────────────────────────────────────
// Le plafond reste SOUS `stop_grace_period` (30 s, docker-compose.yml) : au-delà
// Docker tue le processus sans prévenir.
const DELAI_ARRET_MS = 25_000;
let arretEnCours = false;

async function arreter(signal: string) {
  if (arretEnCours) return;
  arretEnCours = true;
  logger.info(`${signal} reçu - arrêt propre...`);
  const complet = await arreterProprement({
    delaiMs: DELAI_ARRET_MS,
    entrees: [
      { nom: 'travaux planifiés', fermer: arreterCronJobs },
      // Déconnecte les sockets PUIS ferme le serveur HTTP. `httpServer.close()`
      // seul attendait que chaque portail et chaque téléphone connecté en temps
      // réel se déconnecte de lui-même : il ne rendait jamais la main.
      { nom: 'http', fermer: () => io.close() },
    ],
    ressources: [
      { nom: 'console SQL', fermer: fermerConsole },
      { nom: 'base', fermer: () => prisma.$disconnect() },
      { nom: 'redis', fermer: () => redisClient.quit() },
    ],
    surErreur: (nom, err) => logger.error(`Arrêt : échec de fermeture (${nom})`, err),
  });
  if (complet) logger.info('Arrêt terminé');
  else logger.warn(`Arrêt forcé après ${DELAI_ARRET_MS / 1000} s : des requêtes étaient encore en cours`);
  process.exit(0);
}
process.on('SIGTERM', () => void arreter('SIGTERM'));
process.on('SIGINT', () => void arreter('SIGINT'));

bootstrap();
