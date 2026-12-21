import { useEffect, useRef, useState } from 'react';

/** Panneau fermé au clic extérieur ou par Échap. */
export function usePanneau() {
  const [ouvert, setOuvert] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ouvert) return;
    const clic = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOuvert(false); };
    const touche = (e: KeyboardEvent) => { if (e.key === 'Escape') setOuvert(false); };
    document.addEventListener('mousedown', clic);
    document.addEventListener('keydown', touche);
    return () => { document.removeEventListener('mousedown', clic); document.removeEventListener('keydown', touche); };
  }, [ouvert]);
  return { ouvert, setOuvert, ref };
}

export const CHAMP = 'w-full rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-sm focus:border-[rgb(var(--brand-light))]';
