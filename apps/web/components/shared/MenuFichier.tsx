'use client';

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Download, type LucideIcon } from 'lucide-react';

export interface ActionFichier { icone: LucideIcon; titre: string; detail: string; onClick: () => void }

/** Une action du menu : ce qu'on obtient, et à quoi ça sert. */
function Action({ action, fermer }: { action: ActionFichier; fermer: () => void }) {
  const Icone = action.icone;
  return (
    <button type="button" onClick={() => { fermer(); action.onClick(); }}
      className="flex min-h-12 w-full items-center gap-3 rounded-lg bg-gray-50 px-2.5 py-1.5 text-left hover:bg-gray-100">
      <Icone size={18} className="shrink-0 text-[rgb(var(--brand-light))]" aria-hidden="true" />
      <span>
        <span className="block text-sm font-semibold text-gray-800">{action.titre}</span>
        <span className="block text-xs text-gray-600">{action.detail}</span>
      </span>
    </button>
  );
}

/**
 * Le menu unique des fichiers d'une page : exports, puis imports sous un filet.
 * Il remplace la rangée de boutons (Colonnes, Excel, PDF, ZIP, Importer…) qui
 * poussait l'action principale hors du regard.
 */
export function MenuFichier({ titre, sousTitre, exports = [], imports = [], onOuvrir, children }: {
  titre?: string;
  sousTitre?: string;
  exports?: ActionFichier[];
  imports?: ActionFichier[];
  onOuvrir?: () => void;
  /** Réglages de l'export, entre le titre et les actions. */
  children?: React.ReactNode;
}) {
  const [ouvert, setOuvert] = useState(false);
  const racine = useRef<HTMLDivElement>(null);
  const bouton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!ouvert) return;
    const dehors = (e: Event) => { if (!racine.current?.contains(e.target as Node)) setOuvert(false); };
    document.addEventListener('mousedown', dehors);
    document.addEventListener('focusin', dehors);
    return () => { document.removeEventListener('mousedown', dehors); document.removeEventListener('focusin', dehors); };
  }, [ouvert]);

  const fermer = () => { setOuvert(false); bouton.current?.focus(); };
  if (!exports.length && !imports.length) return null;

  return (
    <div ref={racine} className="relative"
      onKeyDown={(e) => { if (ouvert && e.key === 'Escape') { e.stopPropagation(); fermer(); } }}>
      <button ref={bouton} type="button" aria-expanded={ouvert}
        onClick={() => { if (!ouvert) onOuvrir?.(); setOuvert(!ouvert); }}
        className="inline-flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-3.5 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
        <Download size={15} aria-hidden="true" />
        {!exports.length ? 'Importer' : imports.length ? 'Exporter / importer' : 'Exporter'}
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {ouvert && (
        <div className="absolute left-0 top-full z-30 mt-2 flex w-80 max-w-[calc(100vw-7rem)] flex-col gap-2 rounded-xl border border-gray-100 bg-white p-3.5 text-left shadow-xl sm:left-auto sm:right-0">
          {exports.length > 0 && (
            <>
              {titre && <p className="text-sm font-semibold text-gray-800">{titre}</p>}
              {sousTitre && <p className="-mt-1 text-xs text-gray-600">{sousTitre}</p>}
              {children}
              {exports.map((a) => <Action key={a.titre} action={a} fermer={fermer} />)}
            </>
          )}
          {imports.length > 0 && (
            <div className={exports.length ? 'flex flex-col gap-2 border-t border-gray-200 pt-2' : 'flex flex-col gap-2'}>
              {imports.map((a) => <Action key={a.titre} action={a} fermer={fermer} />)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
