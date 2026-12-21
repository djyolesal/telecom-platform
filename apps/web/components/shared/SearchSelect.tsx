'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, Search, X } from 'lucide-react';

export interface SearchSelectOption { value: string; label: string }

/** Casse et accents ignorés : « sokode » trouve « Sokodé ». */
const sansAccents = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * Sélecteur avec recherche pour les longues listes (ex. 700+ sites) : un champ
 * texte filtre les options, clic pour choisir, croix pour effacer. Remplace un
 * <select> classique là où le défilement devient impraticable.
 *
 * Au clavier : flèches pour parcourir, Entrée pour choisir, Échap pour fermer.
 */
export function SearchSelect({
  id,
  value,
  onChange,
  options,
  placeholder = 'Rechercher…',
  emptyLabel,
  ...aria
}: {
  /** Posé par <Field> : le libellé est alors l'élément `${id}-label`. */
  id?: string;
  'aria-label'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
  'aria-required'?: boolean;
  value: string;
  onChange: (value: string) => void;
  options: SearchSelectOption[];
  placeholder?: string;
  /** Libellé de l'option « vide » (ex. « Aucun (raccordement direct) ») - absente si non fourni. */
  emptyLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [actif, setActif] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const boutonRef = useRef<HTMLButtonElement>(null);
  const auto = useId();
  const boutonId = id ?? auto;
  const listeId = `${auto}-liste`;

  const selection = options.find((o) => o.value === value);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) { setOpen(false); setQ(''); }
    };
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, [open]);

  const terme = sansAccents(q.trim());
  const resultats = useMemo(
    () => (terme ? options.filter((o) => sansAccents(o.label).includes(terme)) : options).slice(0, 50),
    [options, terme]
  );

  // L'option « vide » n'est proposée que hors recherche ; elle compte dans le parcours au clavier.
  const lignes = useMemo(
    () => [...(emptyLabel && !terme ? [{ value: '', label: emptyLabel, vide: true }] : []), ...resultats.map((o) => ({ ...o, vide: false }))],
    [emptyLabel, terme, resultats]
  );

  const fermer = () => { setOpen(false); setQ(''); boutonRef.current?.focus(); };
  const choisir = (v: string) => { onChange(v); fermer(); };
  const ouvrir = () => {
    setActif(Math.max(0, lignes.findIndex((l) => l.value === value)));
    setOpen(true);
  };
  const viser = (i: number) => {
    setActif(i);
    document.getElementById(`${listeId}-${i}`)?.scrollIntoView({ block: 'nearest' });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === 'ArrowDown' && e.target === boutonRef.current) { e.preventDefault(); ouvrir(); }
      return;
    }
    if (e.key === 'Escape') { e.stopPropagation(); fermer(); } // ne ferme pas aussi la fenêtre autour
    else if (e.key === 'ArrowDown') { e.preventDefault(); if (lignes.length) viser((actif + 1) % lignes.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (lignes.length) viser((actif - 1 + lignes.length) % lignes.length); }
    else if (e.key === 'Enter') { e.preventDefault(); if (lignes[actif]) choisir(lignes[actif].value); } // jamais l'envoi du formulaire
    else if (e.key === 'Tab') { setOpen(false); setQ(''); }
  };

  return (
    <div className="relative" ref={boxRef} onKeyDown={onKeyDown}>
      <button
        ref={boutonRef}
        id={boutonId}
        type="button"
        onClick={() => (open ? fermer() : ouvrir())}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-describedby={aria['aria-describedby']}
        // Le nom annonce le libellé ET la valeur choisie.
        {...(id
          ? { 'aria-labelledby': `${id}-label ${id}` }
          : { 'aria-label': `${aria['aria-label'] ?? placeholder.replace(/…$/, '')}${selection || emptyLabel ? ` : ${selection?.label ?? emptyLabel}` : ''}` })}
        className={`champ flex w-full items-center justify-between gap-2 rounded-lg border border-gray-200 bg-white py-2 pl-3 text-left text-sm ${selection ? 'pr-14' : 'pr-8'}`}
      >
        <span className={selection ? 'text-gray-800' : 'text-gray-500'}>
          {selection ? selection.label : (emptyLabel ?? placeholder)}
        </span>
      </button>
      <ChevronDown size={15} aria-hidden="true" className="pointer-events-none absolute right-3 top-[1.2rem] -translate-y-1/2 text-gray-500" />
      {selection && (
        <button type="button" aria-label="Effacer la sélection" onClick={() => choisir('')}
          className="absolute right-7 top-[1.2rem] flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-gray-500 hover:text-gray-700">
          <X size={14} />
        </button>
      )}

      {open && (
        <div className="absolute left-0 right-0 top-full z-30 mt-1 rounded-lg border border-gray-200 bg-white shadow-lg">
          <div className="relative border-b border-gray-100 p-2">
            <Search size={14} aria-hidden="true" className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-500" />
            <input
              autoFocus
              value={q}
              onChange={(e) => { e.stopPropagation(); setQ(e.target.value); setActif(0); }}
              placeholder={placeholder}
              role="combobox"
              aria-label={placeholder.replace(/…$/, '')}
              aria-expanded
              aria-controls={listeId}
              aria-autocomplete="list"
              aria-activedescendant={lignes[actif] ? `${listeId}-${actif}` : undefined}
              className="w-full rounded-md bg-gray-50 py-1.5 pl-7 pr-2 text-sm focus:bg-white"
            />
          </div>
          <ul id={listeId} role="listbox" aria-label={placeholder.replace(/…$/, '')} className="max-h-56 overflow-y-auto py-1">
            {lignes.map((o, i) => (
              <li
                key={o.vide ? '__vide' : o.value}
                id={`${listeId}-${i}`}
                role="option"
                aria-selected={o.value === value}
                onClick={() => choisir(o.value)}
                onMouseEnter={() => setActif(i)}
                className={`cursor-pointer px-3 py-1.5 text-sm ${i === actif ? 'bg-[rgb(var(--brand-light)/0.1)]' : ''} ${
                  o.vide ? 'text-gray-500' : o.value === value ? 'font-semibold text-[rgb(var(--brand))]' : 'text-gray-700'}`}
              >
                {o.label}
              </li>
            ))}
          </ul>
          <div role="status">
            {resultats.length === 0 && <p className="px-3 pb-2 text-sm text-gray-500">Aucun résultat</p>}
            {!terme && options.length > 50 && (
              <p className="border-t border-gray-100 px-3 py-1.5 text-xs text-gray-500">{options.length - 50} de plus - affinez la recherche…</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
