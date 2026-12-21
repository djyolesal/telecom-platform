'use client';

import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, Search, X } from 'lucide-react';
import { api } from '@/lib/api';

interface Option { valeur: string; libelle: string }

/**
 * Sélecteur d'une ligne d'une AUTRE table, pour renseigner une clé étrangère.
 *
 * La recherche est faite par l'API (50 résultats max) et non côté navigateur :
 * certaines tables dépassent le millier de lignes (sites, maintenances), un
 * filtrage local sur une page chargée d'avance manquerait la bonne valeur.
 */
export function SelecteurRelation({
  id,
  modeleCible,
  valeur,
  libelleActuel,
  onChange,
  obligatoire,
}: {
  /** Posé par <Field>. */
  id?: string;
  modeleCible: string;
  valeur: string;
  libelleActuel?: string;
  /** Le libellé est fourni en second : de quoi afficher « Site Sokodé 1 » plutôt qu'un uuid. */
  onChange: (valeur: string, libelle?: string) => void;
  obligatoire?: boolean;
}) {
  const [ouvert, setOuvert] = useState(false);
  const [q, setQ] = useState('');
  const [recherche, setRecherche] = useState('');
  const boiteRef = useRef<HTMLDivElement>(null);
  const boutonRef = useRef<HTMLButtonElement>(null);

  // Anti-rafale : une requête après la frappe, pas une par caractère.
  useEffect(() => {
    const t = setTimeout(() => setRecherche(q), 250);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    if (!ouvert) return;
    const onClic = (e: MouseEvent) => {
      if (boiteRef.current && !boiteRef.current.contains(e.target as Node)) { setOuvert(false); setQ(''); }
    };
    document.addEventListener('mousedown', onClic);
    return () => document.removeEventListener('mousedown', onClic);
  }, [ouvert]);

  const { data: options, isLoading } = useQuery({
    queryKey: ['db-options', modeleCible, recherche],
    queryFn: () => api.get(`/admin/db/tables/${modeleCible}/options`, { params: { q: recherche || undefined } })
      .then((r) => r.data.data as Option[]),
    enabled: ouvert,
  });

  const choisi = options?.find((o) => o.valeur === valeur);
  const affichage = choisi?.libelle ?? libelleActuel ?? valeur;

  return (
    <div ref={boiteRef} className="relative"
      onKeyDown={(e) => {
        if (!ouvert || e.key !== 'Escape') return;
        e.stopPropagation(); // ferme la liste, pas la fenêtre autour
        setOuvert(false); setQ('');
        boutonRef.current?.focus();
      }}>
      <button
        ref={boutonRef}
        id={id}
        type="button"
        aria-expanded={ouvert}
        aria-labelledby={id ? `${id}-label ${id}` : undefined}
        onClick={() => setOuvert((o) => !o)}
        className="champ flex w-full items-center rounded-lg border border-gray-300 bg-white py-2 pl-3 pr-14 text-left text-sm"
      >
        <span className={affichage ? 'truncate text-gray-800' : 'text-gray-500'}>
          {affichage || `Choisir dans ${modeleCible}…`}
        </span>
      </button>
      <ChevronDown size={15} aria-hidden="true" className="pointer-events-none absolute right-3 top-[1.2rem] -translate-y-1/2 text-gray-500" />
      {valeur && !obligatoire && (
        <button type="button" aria-label="Effacer la sélection" onClick={() => onChange('')}
          className="absolute right-7 top-[1.2rem] flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-gray-500 hover:text-red-600">
          <X size={14} />
        </button>
      )}

      {ouvert && (
        <div className="absolute z-50 mt-1 w-full rounded-lg border border-gray-200 bg-white shadow-lg">
          <div className="relative border-b border-gray-100 p-2">
            <Search size={14} className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-500" />
            <input aria-label="Rechercher"
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Rechercher…"
              className="w-full rounded border border-gray-200 py-1.5 pl-7 pr-2 text-sm focus:border-[rgb(var(--brand-light))]"
            />
          </div>
          <div className="max-h-56 overflow-auto py-1">
            {isLoading && <p className="px-3 py-2 text-xs text-gray-500">Chargement…</p>}
            {!isLoading && !options?.length && <p className="px-3 py-2 text-xs text-gray-500">Aucun résultat</p>}
            {options?.map((o) => (
              <button
                key={o.valeur}
                type="button"
                onClick={() => { onChange(o.valeur, o.libelle); setOuvert(false); setQ(''); }}
                className={`block w-full px-3 py-1.5 text-left text-sm hover:bg-gray-50 ${o.valeur === valeur ? 'bg-[rgb(var(--brand-light)/0.1)] font-medium' : ''}`}
              >
                {o.libelle}
                <span className="ml-2 text-xs text-gray-500">{o.valeur.slice(0, 8)}</span>
              </button>
            ))}
            {options?.length === 50 && (
              <p className="px-3 py-1.5 text-xs text-gray-500">50 premiers résultats - affinez la recherche.</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
