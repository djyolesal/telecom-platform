import { detectAnomalies } from './intelligence.service';
import { SiteForecast } from './replenishment.service';

const manquants = { lignesEnRetard: [], totaux: {} } as unknown as NonNullable<Parameters<typeof detectAnomalies>[0]>['manquants'];
const site = (nom: string, source: SiteForecast['source'], consoJour: number) =>
  ({ siteId: nom, code: nom, nom, region: 'Kara', source, consoJour, consoTheoriqueJour: 50, tendance: 'STABLE' }) as unknown as SiteForecast;

describe('anomalies de consommation', () => {
  it('le bilan de cuve est une conso mesurée ; estimations et groupes à l\'arrêt sont exclus', async () => {
    const out = await detectAnomalies({
      manquants,
      sitesAll: [site('cuve', 'bilan', 200), site('compteur', 'horametre', 200), site('region', 'regional', 200), site('formule', 'theorique', 200), site('arret', 'bilan', 0)],
    });
    expect(out.map((a) => a.nom).sort()).toEqual(['compteur', 'cuve']);
  });
});
