import { prisma } from '../config/database';
import { env } from '../config/env';
import { getNum, loadSettings } from '../services/settings.service';
import { logger } from '../utils/logger';
import { auPas, autonomieDe, flotteCiternes, forecastSites, SiteForecast } from '../services/replenishment.service';
import { chargerCuves, litresSousHauteur } from '../services/fondCuve.service';
import { rejouerRegle } from '../services/precisionPrevisions.service';
import { SEUIL_VIDE_L } from '../services/bilanCuve.service';
import { chargerEssais, EssaiSite } from '../services/precisionPrevisionsDonnees.service';

/**
 * RÉSERVE MINIMALE : combien de sites entreraient dans les sites à livrer si l'on
 * ne comptait que le gasoil UTILISABLE (au-dessus du robinet), puis si l'on
 * proposait tout site descendu sous une hauteur plancher, quelle que soit son
 * autonomie ? Et ces règles auraient-elles évité des cuves vides ? LECTURE SEULE.
 *
 *   node dist/scripts/compterReserveMinimale.js [hauteur du robinet en cm] > reserve-minimale.csv
 *
 * Les seuils sont des HAUTEURS, converties en litres avec le barème de chaque
 * cuve : 100 L n'ont pas le même sens dans une 2 000 L et dans une 5 000 L.
 * La liste des sites ajoutés (CSV « ; ») sort sur stdout, le résumé sur stderr.
 */
const DEPENDANCE: Record<number, string> = { 0: '100 % gasoil', 1: 'Hybride GE', 2: 'Solaire', 3: 'Secouru CEET' };
const SOURCES: Record<string, string> = { bilan: 'Bilan de cuve', horametre: 'Compteur horaire', historique: 'Historique', regional: 'Régionale', theorique: 'Théorique' };
const MOIS_REJOUES = 5;

const cellule = (v: string | number | null) => {
  if (v == null) return '';
  const t = typeof v === 'number' ? String(Math.round(v * 10) / 10).replace('.', ',') : v;
  return /[";\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const L = (v: number) => `${Math.round(v).toLocaleString('fr-FR').replace(/\u202f/g, ' ')} L`;
const parCle = (l: SiteForecast[], cle: (s: SiteForecast) => string) => {
  const m = new Map<string, number>();
  for (const s of l) m.set(cle(s), (m.get(cle(s)) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || 'aucun';
};

async function main() {
  // Journal limité aux alertes : une ligne d'information se glisserait dans le CSV.
  logger.level = 'warn';
  await loadSettings();
  const horizon = getNum('appro.horizonJours', env.APPRO_HORIZON_JOURS);
  const pas = getNum('appro.pasTourneeLitres', 1000);
  // Citerne moyenne de la flotte : les camions partent à tour de rôle.
  const { capacites } = await flotteCiternes();
  const camion = capacites.reduce((s, c) => s + c, 0) / capacites.length;
  const robinet = process.argv[2] ? Number(process.argv[2].replace(',', '.')) : getNum('carburant.hauteurRobinetCm', 7);
  if (!(robinet >= 0 && robinet <= 50)) throw new Error('Hauteur du robinet attendue en cm, entre 0 et 50.');
  const hauteurs = [3, 5, 8, 13].map((plus) => robinet + plus);

  const maintenant = new Date();
  const depuis = new Date(Date.UTC(maintenant.getUTCFullYear(), maintenant.getUTCMonth() - MOIS_REJOUES + 1, 1));
  // Prévisions SANS fond ni réserve : le point de comparaison.
  const [sites, essais, cuves] = await Promise.all([forecastSites({ all: true, robinetCm: 0, reserveCm: 0 }), chargerEssais(depuis, maintenant), chargerCuves()]);

  // Cuve ni calculable ni de capacité connue : le seuil de cuve vide de la plateforme.
  const niveaux = new Map([robinet, ...hauteurs].map((h) => [h, litresSousHauteur(cuves, h)]));
  const litresA = (h: number, id: string) => niveaux.get(h)!.get(id)?.litres ?? SEUIL_VIDE_L;
  const fond = (id: string) => litresA(robinet, id);

  const suivis = new Set(sites.map((s) => s.siteId));
  const connus = [...niveaux.get(robinet)!].filter(([id]) => suivis.has(id));
  const calcules = connus.filter(([, v]) => !v.estime);
  const parLitres = new Map<number, number>();
  for (const [, v] of calcules) parLitres.set(Math.round(v.litres), (parLitres.get(Math.round(v.litres)) ?? 0) + 1);
  console.error(`FOND DE CUVE : robinet à ${robinet} cm. ${sites.length} sites suivis : ${calcules.length} cuves calculées (barème ou dimensions), ${connus.length - calcules.length} estimées d'après leur capacité, ${sites.length - connus.length} sans rien (${SEUIL_VIDE_L} L supposés).`);
  if (connus.length) {
    const tries = connus.map(([, v]) => v.litres).sort((a, b) => a - b);
    console.error(`  litres inutilisables par cuve : de ${L(tries[0])} à ${L(tries[tries.length - 1])}, médiane ${L(tries[Math.floor(tries.length / 2)])}`);
    console.error(`  valeurs les plus fréquentes (cuves calculées) : ${[...parLitres].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([l, n]) => `${l} L x ${n}`).join(', ') || 'aucune'}`);
  }
  console.error(`  sites sous le robinet aujourd'hui, d'après l'estimation : ${sites.filter((s) => s.stockActuel <= fond(s.siteId)).length}`);

  const utile = (s: SiteForecast) => autonomieDe(s.stockActuel, s.consoJour, fond(s.siteId));
  const court = (a: number | null) => a != null && a <= horizon;
  const dus = sites.filter((s) => court(s.autonomieJours));
  const dusUtile = sites.filter((s) => !court(s.autonomieJours) && court(utile(s)));
  const sousHauteur = (h: number) => sites
    .filter((s) => !court(s.autonomieJours) && !court(utile(s)) && s.stockActuel <= litresA(h, s.siteId))
    .sort((a, b) => a.stockActuel - b.stockActuel);
  const livrables = (l: SiteForecast[]) => l.filter((s) => s.capaciteCuve != null && s.capaciteCuve > 0 && auPas(s.quantiteRecommandee, pas) > 0);
  const ligne = (nom: string, a: SiteForecast[]) => {
    const v = livrables(a);
    const volume = v.reduce((t, x) => t + auPas(x.quantiteRecommandee, pas), 0);
    console.error(`  ${nom.padEnd(32)} | ${String(a.length).padStart(13)} | ${String(a.filter((x) => x.livraisonPrevue).length).padStart(18)} | ${String(v.length).padStart(10)} | ${L(volume).padStart(9)} | ${String(Math.ceil(volume / camion)).padStart(7)}`);
  };

  console.error(`\nAUJOURD'HUI : ${dus.length} sites à livrer si l'on compte tout le stock (autonomie de ${horizon} jours ou moins). Ce que chaque règle ajoute :`);
  console.error(`  ${'règle'.padEnd(32)} | sites ajoutés | déjà sur un camion | livrables |    volume | camions (au moins)`);
  ligne('A. autonomie sur gasoil utile', dusUtile);
  for (const h of hauteurs) ligne(`A + réserve sous ${h} cm`, [...dusUtile, ...sousHauteur(h)]);
  const tous = [...dusUtile, ...sousHauteur(Math.max(...hauteurs))];
  console.error(`  par dépendance (jusqu'à ${Math.max(...hauteurs)} cm) : ${parCle(tous, (s) => DEPENDANCE[s.rangEnergie] ?? '?')}`);
  console.error(`  par région (jusqu'à ${Math.max(...hauteurs)} cm) : ${parCle(tous, (s) => s.region)}`);

  const fondE = (e: EssaiSite) => fond(e.site.id);
  const actuelle = (stock: number, conso: number) => court(autonomieDe(stock, conso));
  const surUtile = (stock: number, conso: number, e: EssaiSite) => actuelle(stock, conso) || court(autonomieDe(stock, conso, fondE(e)));
  const base = rejouerRegle(essais, fondE, actuelle);
  console.error(`\nSUR LE PASSÉ, depuis le ${depuis.toISOString().slice(0, 10).split('-').reverse().join('/')} : ${base.sur} intervalles sans livraison entre deux visites, ${base.vides} finis au robinet ou en dessous.`);
  console.error(`  autonomie sur tout le stock : ${base.signalements} signalements, ${base.signalementsVides} cuves vides vues sur ${base.vides}. Ce que chaque règle ajoute :`);
  console.error(`  ${'règle'.padEnd(32)} | signalements en plus | dont cuve trouvée vide | cuves vides vues au total`);
  const effet = (nom: string, proposer: Parameters<typeof rejouerRegle<EssaiSite>>[2]) => {
    const r = rejouerRegle(essais, fondE, proposer);
    const [plus, vides] = [r.signalements - base.signalements, r.signalementsVides - base.signalementsVides];
    console.error(`  ${nom.padEnd(32)} | ${String(plus).padStart(20)} | ${`${vides} (${plus ? Math.round((100 * vides) / plus) : 0} %)`.padStart(22)} | ${r.signalementsVides} sur ${r.vides}`);
  };
  effet('A. autonomie sur gasoil utile', surUtile);
  for (const h of hauteurs) effet(`A + réserve sous ${h} cm`, (stock, conso, e) => surUtile(stock, conso, e) || stock <= litresA(h, e.site.id));

  console.log(['Site', 'Région', 'Dépendance gasoil', 'Stock estimé (L)', 'Sous le robinet (L)', 'Fond de cuve', 'Gasoil utilisable (L)', 'Dernier stock connu (L)', 'Mesuré le', 'Conso (L/j)', 'Source de la conso', 'Autonomie affichée (j)', 'Autonomie utile (j)', 'Capacité (L)', 'Quantité à livrer (L)', 'Déjà prévu (L)', 'Ajouté par'].join(';'));
  for (const s of tous) {
    const f = niveaux.get(robinet)!.get(s.siteId);
    const u = utile(s);
    const h = hauteurs.find((x) => s.stockActuel <= litresA(x, s.siteId));
    console.log([
      s.nom, s.region, DEPENDANCE[s.rangEnergie] ?? '', s.stockActuel, fond(s.siteId), f ? (f.estime ? 'estimé' : 'calculé') : 'supposé',
      Math.max(0, s.stockActuel - fond(s.siteId)), s.stockMesure, s.derniereMesure?.slice(0, 10) ?? 'jamais', s.consoJour, SOURCES[s.source] ?? s.source,
      s.autonomieJours ?? 'groupe à l\'arrêt', u ?? 'groupe à l\'arrêt', s.capaciteCuve, s.quantiteRecommandee, s.livraisonPrevue?.litres ?? null,
      court(u) ? 'autonomie utile' : `réserve sous ${h} cm`,
    ].map(cellule).join(';'));
  }
}

main()
  .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
