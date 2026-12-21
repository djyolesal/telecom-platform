'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

const FOCALISABLES =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/**
 * Fenêtre superposée du portail : TOUTE fenêtre passe par ici.
 *
 * Elle s'annonce comme un dialogue (nommé par son premier titre), garde le
 * clavier à l'intérieur tant qu'elle est ouverte, se ferme par Échap et rend le
 * focus à l'élément qui l'a ouverte. L'appelant ne fournit que le panneau.
 *
 * `fermerAuFond={false}` : un clic à côté ne ferme pas (formulaires longs).
 * Échap ferme quand même, mais demande confirmation si une saisie est en cours.
 */
export function Modale({
  onClose,
  fermerAuFond = true,
  className,
  fond,
  etiquette,
  children,
}: {
  onClose: () => void;
  fermerAuFond?: boolean;
  /** Classes du panneau (largeur, marges…). */
  className?: string;
  /** Classes du fond, pour les variantes (panneau latéral, visionneuse). */
  fond?: string;
  /** Nom annoncé quand le panneau ne contient pas de titre. */
  etiquette?: string;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titreId = useId();
  const saisie = useRef(false);
  const appuiSurFond = useRef(false);
  // Lu au PREMIER rendu : à l'effet, un champ `autoFocus` a déjà pris le focus.
  const [ouvreur] = useState(() => (typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)));

  useEffect(() => {
    const el = ref.current;
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
    return () => { if (ouvreur?.isConnected) ouvreur.focus({ preventScroll: true }); };
  }, [ouvreur]);

  // Sans tableau de dépendances : le titre peut n'arriver qu'avec les données.
  useEffect(() => {
    const el = ref.current;
    if (!el || etiquette) return;
    const titre = el.querySelector<HTMLElement>('h1, h2, h3');
    if (!titre) return;
    if (!titre.id) titre.id = titreId;
    el.setAttribute('aria-labelledby', titre.id);
  });

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (saisie.current && !confirm('Fermer sans enregistrer votre saisie ?')) return;
      onClose();
      return;
    }
    if (e.key !== 'Tab' || !ref.current) return;
    const cibles = [...ref.current.querySelectorAll<HTMLElement>(FOCALISABLES)].filter((c) => c.getClientRects().length > 0);
    if (!cibles.length) { e.preventDefault(); return; }
    const premier = cibles[0];
    const dernier = cibles[cibles.length - 1];
    const actif = document.activeElement;
    if (e.shiftKey && (actif === premier || actif === ref.current)) { e.preventDefault(); dernier.focus(); }
    else if (!e.shiftKey && actif === dernier) { e.preventDefault(); premier.focus(); }
  };

  return (
    <div
      className={cn('fixed inset-0 z-50 flex justify-center overflow-y-auto bg-black/40 p-4', fond)}
      // Appui ET relâchement sur le fond : sélectionner un texte en débordant
      // du panneau ne doit pas fermer la fenêtre.
      onMouseDown={(e) => { appuiSurFond.current = e.target === e.currentTarget; }}
      onClick={(e) => {
        e.stopPropagation();
        if (fermerAuFond && appuiSurFond.current && e.target === e.currentTarget) onClose();
      }}
      onKeyDown={onKeyDown}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={etiquette}
        tabIndex={-1}
        onChange={() => { saisie.current = true; }}
        // `my-auto` plutôt que `items-center` : plus haute que l'écran, la fenêtre
        // commence en haut et défile, au lieu de déborder des deux côtés.
        className={cn('my-auto h-fit w-full shrink-0 rounded-2xl bg-white p-4 shadow-2xl sm:p-6 md:shrink', className)}
      >
        {children}
      </div>
    </div>
  );
}
