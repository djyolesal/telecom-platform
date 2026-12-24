import { calculerStockSite, GE_PARAMS, SiteGE, StockSite } from '../utils/calculator';
import { forecastSites, SiteForecast } from './replenishment.service';
import { geParams } from './settings.service';
import { stockEtDates } from './stockCourant.service';

/**
 * ÉTAT CARBURANT d'un site, lu par « Stock carburant », la fiche du site, le
 * tableau de bord et l'alerte de 8 h.
 *
 * Ces écrans divisaient le dernier stock CONNU par une conso théorique : une
 * jauge vieille de 20 jours donnait 20 jours d'autonomie de trop, alors que
 * « Réapprovisionnement » annonçait la rupture. L'autonomie et le niveau
 * viennent désormais de la MÊME prévision : stock estimé aujourd'hui et conso
 * réelle du site.
 *
 * Sans prévision (dernière mesure de plus de 120 jours, ou conso incalculable)
 * on n'estime rien : dernier stock connu, niveau jugé dessus, autonomie vide.
 */
export interface EtatCarburant extends StockSite {
  /** `stockLitres` = stock ESTIMÉ aujourd'hui si `estime`, sinon dernier stock connu. */
  estime: boolean;
  /** Dernier stock connu (mesure + livraisons et mouvements depuis) ; null : jamais mesuré. */
  stockConnu: number | null;
  /** Dernier événement qui fonde le stock connu (relevé, jauge ou livraison). */
  dateStock: Date | null;
  /** Litres sous le robinet de sortie, que le groupe ne peut pas utiliser ; null sans prévision. */
  fondCuve: number | null;
  /** Au robinet ou sous la réserve minimale : à livrer, comme sur « Réapprovisionnement ». */
  niveauCuve: SiteForecast['niveauCuve'];
}

export function etatCarburant(
  site: SiteGE,
  connu: number | null,
  dateStock: Date | null,
  prevision: Pick<SiteForecast, 'stockActuel' | 'autonomieJours' | 'fondCuve' | 'niveauCuve'> | null,
  params = GE_PARAMS,
): EtatCarburant {
  const retenu = connu == null ? null : prevision ? prevision.stockActuel : connu;
  const stock = calculerStockSite(site, retenu == null ? null : { volumeGasoilLitres: retenu }, params, prevision);
  const estime = connu != null && prevision != null;
  return {
    ...stock,
    // Seule la prévision donne une autonomie : le dernier stock connu divisé
    // par la conso ne dit rien d'aujourd'hui.
    autonomieJours: estime ? prevision.autonomieJours : null,
    estime,
    stockConnu: connu != null ? Math.round(connu) : null,
    dateStock: connu != null ? dateStock : null,
    fondCuve: estime ? prevision.fondCuve : null,
    niveauCuve: estime ? prevision.niveauCuve : null,
  };
}

/** État carburant de plusieurs sites, en deux lectures pour tout le parc. */
export async function etatsCarburant<T extends SiteGE & { id: string }>(sites: T[]): Promise<Map<string, EtatCarburant>> {
  const [{ stock, dates }, previsions] = await Promise.all([stockEtDates(), forecastSites({ all: true })]);
  const parSite = new Map(previsions.map((f) => [f.siteId, f]));
  const params = geParams();
  return new Map(sites.map((s) => {
    const f = parSite.get(s.id) ?? null;
    // Repli : un site livré mais jamais relevé peut n'être connu que de la prévision.
    const connu = stock.get(s.id) ?? f?.stockMesure ?? null;
    const date = dates.get(s.id) ?? (f?.derniereMesure ? new Date(f.derniereMesure) : null);
    return [s.id, etatCarburant(s, connu, date, f, params)];
  }));
}
