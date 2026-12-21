'use client';

import { useId, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, FileText } from 'lucide-react';
import { api } from '@/lib/api';
import { downloadFile } from '@/lib/download';
import { apparierColonnes, FeuilleExport, useAnnoncerMenuExport, useTableauxAffiches } from '@/lib/colonnesTableau';
import { compter } from '@/lib/utils';
import { ActionFichier, MenuFichier } from './MenuFichier';

/** Au-delà, l'API coupe le fichier (EXPORT_MAX côté serveur). */
const LIGNES_MAX = 5000;

/**
 * Menu « Exporter » d'une page : Excel et PDF sur la même route
 * (`{base}/xlsx`, `{base}/pdf`), avec les colonnes du tableau affiché ou
 * toutes. L'API donne les colonnes du fichier (`?colonnes=?`) ; le registre
 * `colonnesTableau` donne celles de l'écran.
 */
export function MenuExport({ base, name, query, nb, quoi, complet, autres = [], imports = [] }: {
  base: string;
  name: string;
  /** Filtres en cours : le fichier doit être le même document que l'écran. */
  query?: string;
  /** Nombre d'éléments exportés, et leur nom (singulier, pluriel). */
  nb?: number;
  quoi?: [string, string];
  /** Précision sous « Toutes les colonnes ». */
  complet?: string;
  /** Autres fichiers de la page (ZIP, CSV…). */
  autres?: ActionFichier[];
  imports?: ActionFichier[];
}) {
  const groupe = useId();
  const client = useQueryClient();
  const [ouvertUneFois, setOuvertUneFois] = useState(false);
  const [toutes, setToutes] = useState(false);
  const affiches = useTableauxAffiches();
  useAnnoncerMenuExport();

  const q = query ? `?${query}` : '';
  const colonnesFichier = {
    queryKey: ['colonnes-export', base],
    queryFn: () => api.get(`${base}/xlsx${q}${q ? '&' : '?'}colonnes=%3F`)
      .then((r) => (Array.isArray(r.data?.data) ? r.data.data : []) as FeuilleExport[]),
    staleTime: 10 * 60_000,
    retry: false,
  };
  const { data: feuilles, isLoading, isError } = useQuery({ ...colonnesFichier, enabled: ouvertUneFois && affiches.length > 0 });
  const choix = useMemo(() => (feuilles ? apparierColonnes(affiches, feuilles) : null), [affiches, feuilles]);

  const telecharger = async (format: 'xlsx' | 'pdf') => {
    let colonnes = '';
    if (!toutes && affiches.length) {
      // Clic avant la fin du chargement : on attend la liste plutôt que d'envoyer tout.
      const f = feuilles ?? await client.ensureQueryData(colonnesFichier).catch(() => []);
      colonnes = apparierColonnes(affiches, f)?.colonnes ?? '';
    }
    const suite = colonnes ? `${q ? `${q}&` : '?'}colonnes=${encodeURIComponent(colonnes)}` : q;
    await downloadFile(`${base}/${format}${suite}`, `${name}.${format}`);
  };

  const radio = 'flex min-h-8 cursor-pointer items-center gap-2.5 text-sm text-gray-800';
  return (
    <MenuFichier
      titre={nb != null && quoi ? `Exporter ${compter(nb, ...quoi)}` : 'Exporter'}
      sousTitre={query ? 'Selon les filtres en cours' : undefined}
      onOuvrir={() => setOuvertUneFois(true)}
      exports={[
        { icone: Download, titre: 'Excel', detail: 'Pour trier et calculer', onClick: () => telecharger('xlsx') },
        { icone: FileText, titre: 'PDF', detail: 'Pour imprimer ou transmettre', onClick: () => telecharger('pdf') },
        ...autres,
      ]}
      imports={imports}
    >
      {nb != null && nb > LIGNES_MAX && (
        <p className="text-xs text-amber-800">Le fichier s&apos;arrête à {LIGNES_MAX.toLocaleString('fr-FR')} lignes : ajoutez un filtre pour tout avoir.</p>
      )}
      {affiches.length > 0 && isLoading && <p role="status" className="text-xs text-gray-600">Lecture des colonnes…</p>}
      {isError && <p className="text-xs text-amber-800">Choix des colonnes indisponible : le fichier les contiendra toutes.</p>}
      {choix && (
        <fieldset>
          <legend className="text-xs font-semibold text-gray-600">Colonnes du fichier</legend>
          <label className={radio}>
            <input type="radio" name={groupe} checked={!toutes} onChange={() => setToutes(false)} className="h-4 w-4 accent-[rgb(var(--brand))]" />
            Celles du tableau ({choix.nb})
          </label>
          {!toutes && (choix.absentes.length > 0 || choix.autresFeuilles) && (
            <p className="pb-1 pl-[26px] text-xs text-gray-600">
              {choix.absentes.length > 0 && `Pas dans le fichier : ${choix.absentes.join(', ')}. `}
              {choix.autresFeuilles && 'Les autres feuilles restent complètes.'}
            </p>
          )}
          <label className={radio}>
            <input type="radio" name={groupe} checked={toutes} onChange={() => setToutes(true)} className="h-4 w-4 accent-[rgb(var(--brand))]" />
            Toutes les colonnes
          </label>
          {complet && <p className="pl-[26px] text-xs text-gray-600">{complet}</p>}
        </fieldset>
      )}
    </MenuFichier>
  );
}
