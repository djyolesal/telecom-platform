import { cn } from '@/lib/utils';

export interface ChoixOnglet<T extends string> { value: T; label: React.ReactNode; icon?: React.ElementType }

interface Props<T extends string> {
  /** Nom du groupe, annoncé par le lecteur d'écran. */
  etiquette: string;
  options: ReadonlyArray<ChoixOnglet<T>>;
  value: T;
  onChange: (v: T) => void;
  className?: string;
}

/** Onglets soulignés : les volets d'une page. Sur téléphone, la rangée défile. */
export function Onglets<T extends string>({ etiquette, options, value, onChange, className }: Props<T>) {
  return (
    <div role="group" aria-label={etiquette} className={cn('mb-4 flex gap-1 overflow-x-auto overflow-y-hidden border-b border-gray-200', className)}>
      {options.map(({ value: v, label, icon: Icon }) => (
        <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)}
          className={cn('flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-4 py-2 text-sm font-medium focus-visible:-outline-offset-2 max-md:min-h-11 max-md:px-3',
            v === value ? 'border-[rgb(var(--brand))] text-[rgb(var(--brand))]' : 'border-transparent text-gray-600 hover:text-gray-800')}>
          {Icon && <Icon size={15} aria-hidden="true" />}
          {label}
        </button>
      ))}
    </div>
  );
}

/** Choix exclusif compact : deux ou trois façons de voir la même liste. */
export function Segments<T extends string>({ etiquette, options, value, onChange, className }: Props<T>) {
  return (
    <div role="group" aria-label={etiquette} className={cn('flex w-fit max-w-full gap-1 overflow-x-auto rounded-lg bg-gray-100 p-1', className)}>
      {options.map(({ value: v, label }) => (
        <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)}
          className={cn('shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium focus-visible:-outline-offset-2 max-md:min-h-10',
            v === value ? 'bg-white text-[rgb(var(--brand))] shadow-sm' : 'text-gray-600 hover:text-gray-800')}>
          {label}
        </button>
      ))}
    </div>
  );
}
