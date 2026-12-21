'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle } from 'lucide-react';
import { api } from '@/lib/api';
import { fmtDate } from '@/lib/utils';
import { Button } from './Button';

interface Fiche {
  id: string; nom: string; region: string; type: 'ROLE' | 'GE_NON_PREVU' | 'GE_ABSENT';
  configuration: string; role: string; roleAttendu: string;
  dernierReleveCEET: string | null; dernierReleveGE: string | null;
}

const TITRES: Record<Fiche['type'], { titre: string; aide: string }> = {
  ROLE: {
    titre: 'Rôle du GE incompatible avec la configuration',
    aide: 'Si la configuration est juste, cochez le site et corrigez le rôle. Si elle est fausse (par exemple plus de CEET sur place), ouvrez la fiche.',
  },
  GE_NON_PREVU: {
    titre: 'Un GE est déclaré, la configuration n\'en prévoit pas',
    aide: 'À régler sur la fiche : choisissez une configuration avec GE, ou enregistrez sans GE.',
  },
  GE_ABSENT: {
    titre: 'La configuration prévoit un GE, la fiche dit « Pas de GE »',
    aide: 'À régler sur la fiche : renseignez le groupe, ou choisissez une configuration sans GE.',
  },
};

/**
 * Fiches dont la configuration énergie et le rôle du GE se contredisent.
 * Masqué quand tout est cohérent. Rien n'est coché d'avance : le champ faux
 * peut être l'un ou l'autre, les derniers relevés aident à trancher.
 */
export function CoherenceEnergieBloc() {
  const queryClient = useQueryClient();
  const [ouvert, setOuvert] = useState(false);
  const [choisis, setChoisis] = useState<Set<string>>(new Set());
  const { data } = useQuery({
    queryKey: ['coherence-energie'],
    queryFn: () => api.get('/sites/energie/coherence').then((r) => r.data.data as Fiche[]),
    staleTime: 60_000,
  });
  const aligner = useMutation({
    mutationFn: () => api.post('/sites/energie/coherence', { siteIds: [...choisis] }),
    onSuccess: () => {
      setChoisis(new Set());
      queryClient.invalidateQueries({ queryKey: ['coherence-energie'] });
      queryClient.invalidateQueries({ queryKey: ['sites'] });
      queryClient.invalidateQueries({ queryKey: ['site'] });
    },
  });
  if (!data?.length) return null;

  const basculer = (ids: string[], cocher: boolean) => setChoisis((c) => {
    const n = new Set(c);
    ids.forEach((i) => (cocher ? n.add(i) : n.delete(i)));
    return n;
  });

  return (
    <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-4">
      <button type="button" onClick={() => setOuvert((v) => !v)} className="flex w-full items-center justify-between gap-3 text-left">
        <p className="flex items-center gap-2 text-sm text-amber-900">
          <AlertTriangle size={16} className="shrink-0" />
          <span><span className="font-semibold">Énergie : {data.length} fiche(s) contradictoire(s)</span> entre la configuration et le rôle du GE</span>
        </p>
        <span className="shrink-0 text-xs font-medium text-amber-900 underline">{ouvert ? 'Masquer' : 'Voir les sites'}</span>
      </button>
      {ouvert && (Object.keys(TITRES) as Fiche['type'][]).map((type) => {
        const fiches = data.filter((f) => f.type === type);
        if (!fiches.length) return null;
        const ids = fiches.map((f) => f.id);
        const tous = ids.every((i) => choisis.has(i));
        return (
          <div key={type} className="mt-4">
            <p className="text-sm font-semibold text-gray-800">{TITRES[type].titre} ({fiches.length})</p>
            <p className="mt-0.5 text-xs text-gray-600">{TITRES[type].aide}</p>
            <div className="mt-2 max-h-80 overflow-auto rounded-lg border border-amber-200 bg-white">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-gray-50 text-left text-xs text-gray-500">
                  <tr>
                    {type === 'ROLE' && <th className="w-8 px-3 py-2"><input type="checkbox" aria-label="Tout cocher" checked={tous} onChange={() => basculer(ids, !tous)} /></th>}
                    <th className="px-3 py-2">Site</th><th className="px-3 py-2">Configuration</th><th className="px-3 py-2">GE déclaré</th>
                    {type === 'ROLE' && <th className="px-3 py-2">Rôle attendu</th>}
                    <th className="px-3 py-2">Dernier relevé CEET</th><th className="px-3 py-2">Dernier relevé GE</th><th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {fiches.map((f) => (
                    <tr key={f.id} className="border-t border-gray-100">
                      {type === 'ROLE' && <td className="px-3 py-1.5"><input type="checkbox" aria-label={f.nom} checked={choisis.has(f.id)} onChange={(e) => basculer([f.id], e.target.checked)} /></td>}
                      <td className="px-3 py-1.5 font-medium text-gray-800">{f.nom} <span className="font-normal text-gray-500">{f.region}</span></td>
                      <td className="px-3 py-1.5">{f.configuration}</td>
                      <td className="px-3 py-1.5 text-amber-700">{f.role}</td>
                      {type === 'ROLE' && <td className="px-3 py-1.5">{f.roleAttendu}</td>}
                      <td className="px-3 py-1.5">{f.dernierReleveCEET ? fmtDate(f.dernierReleveCEET) : 'aucun'}</td>
                      <td className="px-3 py-1.5">{f.dernierReleveGE ? fmtDate(f.dernierReleveGE) : 'aucun'}</td>
                      <td className="px-3 py-1.5 text-right"><Link href={`/sites/${f.id}/modifier`} className="text-xs font-medium text-[rgb(var(--brand-light))] hover:underline">Ouvrir la fiche</Link></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {type === 'ROLE' && (
              <div className="mt-2 flex items-center gap-3">
                <Button type="button" disabled={!choisis.size} loading={aligner.isPending} onClick={() => aligner.mutate()}>
                  Corriger le rôle du GE ({choisis.size})
                </Button>
                {aligner.isError && <span className="text-xs text-red-600">La correction a échoué, réessayez.</span>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
