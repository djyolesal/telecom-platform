import { prisma } from '../config/database';
import { env } from '../config/env';
import { geParams, getNum, loadSettings } from '../services/settings.service';
import { logger } from '../utils/logger';
import { auPas, forecastSites, SiteForecast } from '../services/replenishment.service';
import { rejouerReserve } from '../services/precisionPrevisions.service';
import { chargerEssais } from '../services/precisionPrevisionsDonnees.service';

/**
 * RÉSERVE MINIMALE : combien de sites entreraient dans les sites à livrer si l'on
 * proposait tout site sous un stock plancher, quelle que soit son autonomie ?
 * Et la règle aurait-elle évité des cuves vides ? LECTURE SEULE.
 *
 *   node dist/scripts/compterReserveMinimale.js > reserve-minimale.csv
 *
 * La liste des sites ajoutés (CSV « ; ») sort sur stdout, le résumé sur stderr.
 */
const DEPENDANCE: Record<number, string> = { 0: '100 % gasoil', 1: 'Hybride GE', 2: 'Solaire', 3: 'Secouru CEET' };
const SOURCES: Record<string, string> = { bilan: 'Bilan de cuve', horametre: 'Compteur horaire', historique: 'Historique', regional: 'Régionale', theorique: 'Théorique' };
const DAY = 86_400_000;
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
  const camion = getNum('appro.camionCapaciteLitres', env.CAMION_CAPACITE_LITRES);
  const regle = geParams().seuilCritiqueLitres;
  const seuils = [...new Set([100, 200, regle, 500])].sort((a, b) => a - b);

  const maintenant = new Date();
  const depuis = new Date(Date.UTC(maintenant.getUTCFullYear(), maintenant.getUTCMonth() - MOIS_REJOUES + 1, 1));
  const [sites, essais] = await Promise.all([forecastSites({ all: true }), chargerEssais(depuis, maintenant)]);

  const dus = sites.filter((s) => s.autonomieJours != null && s.autonomieJours <= horizon);
  const hors = sites.filter((s) => !dus.includes(s));
  const ajoutes = (seuil: number) => hors.filter((s) => s.stockActuel <= seuil).sort((a, b) => a.stockActuel - b.stockActuel);
  const livrables = (l: SiteForecast[]) => l.filter((s) => s.capaciteCuve != null && s.capaciteCuve > 0 && auPas(s.quantiteRecommandee, pas) > 0);

  console.error(`AUJOURD'HUI : ${sites.length} sites suivis, ${dus.length} déjà proposés (autonomie de ${horizon} jours ou moins).`);
  console.error(`Sites que la réserve AJOUTERAIT (stock estimé sous le seuil, autonomie au-delà de ${horizon} jours) :`);
  console.error('   seuil | sites ajoutés | déjà sur un camion | livrables (au moins un pas) |   volume | camions (au moins)');
  for (const s of seuils) {
    const a = ajoutes(s);
    const v = livrables(a);
    const volume = v.reduce((t, x) => t + auPas(x.quantiteRecommandee, pas), 0);
    console.error(`  ${`${s} L`.padStart(6)} | ${String(a.length).padStart(13)} | ${String(a.filter((x) => x.livraisonPrevue).length).padStart(18)} | ${String(v.length).padStart(27)} | ${L(volume).padStart(8)} | ${String(Math.ceil(volume / camion)).padStart(7)}${s === regle ? '   <- stock critique réglé' : ''}`);
  }
  const retenus = ajoutes(regle);
  console.error(`\nAu seuil de ${regle} L : ${retenus.length} sites`);
  console.error(`  par dépendance : ${parCle(retenus, (s) => DEPENDANCE[s.rangEnergie] ?? '?')}`);
  console.error(`  par région : ${parCle(retenus, (s) => s.region)}`);
  console.error(`  cuve mesurée il y a plus de 30 jours, ou jamais : ${retenus.filter((s) => !s.derniereMesure || maintenant.getTime() - new Date(s.derniereMesure).getTime() > 30 * DAY).length}`);
  console.error(`  cuve sans capacité renseignée (aucune livraison possible) : ${retenus.filter((s) => !(s.capaciteCuve != null && s.capaciteCuve > 0)).length}`);
  console.error(`  petite cuve ou besoin sous ${pas} L : ${retenus.filter((s) => s.capaciteCuve != null && s.capaciteCuve > 0 && auPas(s.quantiteRecommandee, pas) <= 0 && !s.livraisonPrevue).length}`);

  const base = rejouerReserve(essais, 0, horizon);
  console.error(`\nSUR LE PASSÉ, depuis le ${depuis.toISOString().slice(0, 10).split('-').reverse().join('/')} : ${base.sur} intervalles sans livraison entre deux visites, ${base.vides} finis cuve vide, dont ${base.videsDejaProposees} que l'autonomie seule faisait déjà proposer.`);
  console.error('Ce que la réserve aurait ajouté :');
  console.error('   seuil | signalements en plus | dont cuve trouvée vide | cuves vides vues au total');
  for (const s of seuils) {
    const r = rejouerReserve(essais, s, horizon);
    console.error(`  ${`${s} L`.padStart(6)} | ${String(r.ajouts).padStart(20)} | ${`${r.ajoutsVides} (${r.ajouts ? Math.round((100 * r.ajoutsVides) / r.ajouts) : 0} %)`.padStart(22)} | ${r.videsDejaProposees + r.ajoutsVides} sur ${r.vides}`);
  }

  console.log(['Site', 'Région', 'Dépendance gasoil', 'Stock estimé (L)', 'Dernier stock connu (L)', 'Mesuré le', 'Conso (L/j)', 'Source de la conso', 'Autonomie (j)', 'Capacité (L)', 'Quantité à livrer (L)', 'Déjà prévu (L)'].join(';'));
  for (const s of ajoutes(Math.max(...seuils))) {
    console.log([
      s.nom, s.region, DEPENDANCE[s.rangEnergie] ?? '', s.stockActuel, s.stockMesure, s.derniereMesure?.slice(0, 10) ?? 'jamais', s.consoJour, SOURCES[s.source] ?? s.source,
      s.autonomieJours ?? 'groupe à l\'arrêt', s.capaciteCuve, s.quantiteRecommandee, s.livraisonPrevue?.litres ?? null,
    ].map(cellule).join(';'));
  }
}

main()
  .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
