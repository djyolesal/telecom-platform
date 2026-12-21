'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ChevronDown, ChevronUp } from 'lucide-react';
import { api } from '@/lib/api';
import { compter, fmtDate } from '@/lib/utils';
import { Button } from './Button';
import { defilable } from '@/lib/defilable';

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

interface Couverture { total: number; configures: number; restants: { id: string; nom: string; region: string }[] }

/**
 * Ce qui manque ou se contredit sur les fiches, en UNE ligne : deux bandeaux
 * empilés repoussaient la liste des sites sous la moitié de l'écran. Chaque
 * bouton ouvre son détail dessous. Masqué quand tout est en ordre.
 */
export function FichesACompleter({ energie }: { /** Fiches énergie : réservé à qui peut corriger. */ energie: boolean }) {
  const [ouvert, setOuvert] = useState<'energie' | 'cuves' | null>(null);
  const { data: fiches } = useQuery({
    queryKey: ['coherence-energie'],
    queryFn: () => api.get('/sites/energie/coherence').then((r) => r.data.data as Fiche[]),
    staleTime: 60_000,
    enabled: energie,
  });
  // Campagne « cuves calculables » : sites avec GE dont la hauteur ne se
  // convertit pas encore en litres (à mesurer, ou à charger d'un certificat).
  const { data: cuves } = useQuery({
    queryKey: ['cuves-couverture'],
    queryFn: () => api.get('/sites/cuves/couverture').then((r) => r.data.data as Couverture),
    staleTime: 5 * 60_000,
  });
  const nbEnergie = energie ? fiches?.length ?? 0 : 0;
  const nbCuves = cuves?.restants.length ?? 0;
  if (!nbEnergie && !nbCuves) return null;

  const bouton = (cle: 'energie' | 'cuves', nb: number, texte: string) => (
    <button type="button" aria-expanded={ouvert === cle} onClick={() => setOuvert(ouvert === cle ? null : cle)}
      className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-amber-400 bg-white px-3 text-sm font-medium text-amber-900 hover:bg-amber-100">
      <b>{nb}</b> {texte}
      {ouvert === cle ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
    </button>
  );

  return (
    <section aria-label="Fiches à compléter" className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="inline-flex items-center gap-2 text-sm font-semibold text-amber-900">
          <AlertTriangle size={16} aria-hidden="true" /> Fiches à compléter
        </span>
        {nbEnergie > 0 && bouton('energie', nbEnergie, nbEnergie > 1 ? 'fiches énergie contradictoires' : 'fiche énergie contradictoire')}
        {nbCuves > 0 && bouton('cuves', nbCuves, nbCuves > 1 ? 'cuves à configurer' : 'cuve à configurer')}
      </div>
      {ouvert === 'energie' && nbEnergie > 0 && <DetailEnergie data={fiches!} />}
      {ouvert === 'cuves' && nbCuves > 0 && <DetailCuves data={cuves!} />}
    </section>
  );
}

function DetailCuves({ data }: { data: Couverture }) {
  return (
    <div className="pb-1.5 pt-3">
      <p className="text-sm text-amber-900">
        {data.configures} cuves sur {data.total} sont prêtes ({Math.round((data.configures / data.total) * 100)} %).
        Il manque les dimensions ou le barème sur {compter(data.restants.length, 'site')} : sans eux, la hauteur mesurée ne se convertit pas en litres.
      </p>
      <ul className="mt-2 flex max-h-80 flex-wrap gap-1.5 overflow-auto">
        {data.restants.map((s) => (
          <li key={s.id}>
            <Link href={`/sites/${s.id}/modifier`} title={s.region}
              className="inline-flex min-h-7 items-center rounded-full border border-gray-300 bg-white px-2.5 text-xs text-gray-700 hover:bg-gray-50 hover:underline">
              {s.nom}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Fiches dont la configuration énergie et le rôle du GE se contredisent. Rien
 * n'est coché d'avance : le champ faux peut être l'un ou l'autre, les derniers
 * relevés aident à trancher.
 */
function DetailEnergie({ data }: { data: Fiche[] }) {
  const queryClient = useQueryClient();
  const [choisis, setChoisis] = useState<Set<string>>(new Set());
  const aligner = useMutation({
    mutationFn: () => api.post('/sites/energie/coherence', { siteIds: [...choisis] }),
    onSuccess: () => {
      setChoisis(new Set());
      queryClient.invalidateQueries({ queryKey: ['coherence-energie'] });
      queryClient.invalidateQueries({ queryKey: ['sites'] });
      queryClient.invalidateQueries({ queryKey: ['site'] });
    },
  });

  const basculer = (ids: string[], cocher: boolean) => setChoisis((c) => {
    const n = new Set(c);
    ids.forEach((i) => (cocher ? n.add(i) : n.delete(i)));
    return n;
  });

  return (
    <div className="pb-1.5 pt-3">
      <p className="text-sm text-amber-900">La configuration et le rôle du GE ne vont pas ensemble.</p>
      {(Object.keys(TITRES) as Fiche['type'][]).map((type) => {
        const fiches = data.filter((f) => f.type === type);
        if (!fiches.length) return null;
        const ids = fiches.map((f) => f.id);
        const tous = ids.every((i) => choisis.has(i));
        return (
          <div key={type} className="mt-3">
            <p className="text-sm font-semibold text-gray-800">{TITRES[type].titre} ({fiches.length})</p>
            <p className="mt-0.5 text-xs text-gray-600">{TITRES[type].aide}</p>
            <div ref={defilable} className="mt-2 max-h-80 overflow-auto rounded-lg border border-amber-200 bg-white">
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
