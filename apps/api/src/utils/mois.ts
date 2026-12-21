import { format } from 'date-fns';
import { fr } from 'date-fns/locale';

/** « août 26 », « juil. 26 » : libellé de mois des séries affichées à l'écran. */
export const moisCourt = (d: Date): string => format(d, 'MMM yy', { locale: fr });
