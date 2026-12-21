import { useEffect } from 'react';

const DEFAUT = 'E&M OpS - Supervision';

/**
 * Titre de l'onglet : toutes les pages portaient le même, impossible de les
 * distinguer dans les onglets, l'historique ou au lecteur d'écran.
 *
 * Next pose le titre par défaut APRÈS le montage (métadonnées diffusées en
 * dernier) et écrasait le nôtre une fois sur deux : on le repose quand il
 * revient. On ne corrige que le titre par défaut, jamais un autre.
 */
export function useTitrePage(titre: string) {
  useEffect(() => {
    const voulu = `${titre} - E&M OpS`;
    document.title = voulu;
    const veille = new MutationObserver(() => { if (document.title === DEFAUT) document.title = voulu; });
    veille.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => { veille.disconnect(); document.title = DEFAUT; };
  }, [titre]);
}
