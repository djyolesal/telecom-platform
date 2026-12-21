import Link from 'next/link';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * Les boutons du portail. Ne pas recoder un bouton à la main :
 * - `Button` / `ButtonLink` : une action avec son libellé ;
 * - `BoutonIcone` : une icône seule (modifier, supprimer, fermer) ;
 * - `BoutonTexte` : une action secondaire en forme de lien ;
 * - `Pastille` : un filtre ou un raccourci qui s'allume.
 * Restent natifs : lignes de liste, cartes cliquables, onglets, listes déroulantes.
 */

type Variant = 'primary' | 'secondary' | 'danger' | 'ghost';
type Taille = 'md' | 'sm';

const VARIANTS: Record<Variant, string> = {
  primary: 'bg-[rgb(var(--brand))] text-white hover:bg-[rgb(var(--brand-light))]',
  secondary: 'bg-white text-gray-700 border border-gray-200 hover:bg-gray-50',
  danger: 'bg-red-600 text-white hover:bg-red-700',
  ghost: 'text-gray-600 hover:bg-gray-100',
};

const BASE = 'inline-flex items-center justify-center rounded-lg font-medium transition-colors disabled:opacity-60 disabled:cursor-not-allowed';
// Au doigt (moins de 768 px), 40 px de haut au moins.
const TAILLES: Record<Taille, string> = {
  md: 'gap-2 px-3.5 py-2 text-sm max-md:min-h-10',
  sm: 'gap-1.5 px-2.5 py-1 text-xs min-h-7 max-md:min-h-10',
};

interface BaseProps {
  variant?: Variant;
  size?: Taille;
  loading?: boolean;
  icon?: React.ElementType;
  className?: string;
  children: React.ReactNode;
}

type Natif = Omit<React.ComponentPropsWithRef<'button'>, 'children'>;

export function Button({
  variant = 'primary',
  size = 'md',
  loading,
  icon: Icon,
  className,
  children,
  ...props
}: BaseProps & Natif) {
  const px = size === 'sm' ? 13 : 15;
  return (
    <button {...props} disabled={loading || props.disabled} className={cn(BASE, TAILLES[size], VARIANTS[variant], className)}>
      {loading ? <Loader2 size={px} className="animate-spin" aria-hidden="true" /> : Icon && <Icon size={px} aria-hidden="true" />}
      {children}
    </button>
  );
}

/** `externe` : nouvel onglet (carte, PDF, outil tiers). */
export function ButtonLink({
  href,
  externe,
  variant = 'primary',
  size = 'md',
  icon: Icon,
  className,
  children,
}: { href: string; externe?: boolean } & Omit<BaseProps, 'loading'>) {
  const cls = cn(BASE, TAILLES[size], VARIANTS[variant], className);
  const contenu = <>{Icon && <Icon size={size === 'sm' ? 13 : 15} aria-hidden="true" />}{children}</>;
  return externe
    ? <a href={href} target="_blank" rel="noopener noreferrer" className={cls}>{contenu}</a>
    : <Link href={href} className={cls}>{contenu}</Link>;
}

const TONS_ICONE = {
  neutre: 'text-gray-500 hover:bg-gray-100 hover:text-gray-800',
  danger: 'text-gray-500 hover:bg-red-50 hover:text-red-600',
  valider: 'text-green-700 hover:bg-green-50',
  marque: 'text-[rgb(var(--brand))] hover:bg-[rgb(var(--brand-tint))]',
};

/** Icône seule. `label` est obligatoire : annoncé, et montré au survol. */
export function BoutonIcone({
  label,
  icon: Icon,
  ton = 'neutre',
  petit,
  className,
  ...props
}: { label: string; icon: React.ElementType; ton?: keyof typeof TONS_ICONE; /** Dans une étiquette de filtre. */ petit?: boolean } & Omit<Natif, 'aria-label'>) {
  return (
    <button
      type="button"
      title={label}
      {...props}
      aria-label={label}
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-md transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        petit ? 'h-6 w-6' : 'h-8 w-8 max-md:h-10 max-md:w-10',
        TONS_ICONE[ton],
        className,
      )}
    >
      <Icon size={petit ? 13 : 16} aria-hidden="true" />
    </button>
  );
}

const TONS_TEXTE = {
  lien: 'text-[rgb(var(--brand-light))]',
  danger: 'text-red-600',
  discret: 'text-gray-600',
};

/** Action secondaire en forme de lien : « Effacer », « Tout », « Ajouter un point ». */
export function BoutonTexte({
  ton = 'lien',
  icon: Icon,
  className,
  children,
  ...props
}: { ton?: keyof typeof TONS_TEXTE; icon?: React.ElementType; children: React.ReactNode } & Natif) {
  return (
    <button
      type="button"
      {...props}
      className={cn('inline-flex min-h-6 items-center gap-1 text-left text-xs font-medium hover:underline disabled:cursor-not-allowed disabled:opacity-50', TONS_TEXTE[ton], className)}
    >
      {Icon && <Icon size={14} className="shrink-0" aria-hidden="true" />}
      {children}
    </button>
  );
}

/** Filtre ou raccourci à bascule : l'état est annoncé, pas seulement coloré. */
export function Pastille({
  actif,
  className,
  children,
  ...props
}: { actif: boolean; children: React.ReactNode } & Natif) {
  return (
    <button
      type="button"
      {...props}
      aria-pressed={actif}
      className={cn(
        'inline-flex min-h-8 items-center gap-1.5 rounded-full border px-3 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 max-md:min-h-10',
        actif
          ? 'border-[rgb(var(--brand))] bg-[rgb(var(--brand))] text-white'
          : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50',
        className,
      )}
    >
      {children}
    </button>
  );
}
