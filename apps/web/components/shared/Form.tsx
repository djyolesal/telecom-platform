import { Children, cloneElement, isValidElement, useId } from 'react';
import { cn } from '@/lib/utils';

/** Champ que <Field> peut relier : saisie native ou composant de saisie (pas un <div>). */
const estChamp = (e: React.ReactNode): e is React.ReactElement<Record<string, unknown>> =>
  isValidElement(e) && (['function', 'object'].includes(typeof e.type) || ['input', 'select', 'textarea'].includes(e.type as string));

/**
 * Libellé + champ, RELIÉS : cliquer le libellé donne le focus au champ, et le
 * lecteur d'écran annonce libellé, caractère obligatoire, aide et erreur.
 *
 * Le premier champ enfant reçoit l'identifiant. Un composant de saisie maison
 * doit donc accepter `id` (et peut lire son libellé par `${id}-label`). Quand
 * l'enfant est un bloc de plusieurs champs, l'ensemble devient un groupe nommé.
 */
export function Field({
  label,
  required,
  error,
  hint,
  children,
  className,
}: {
  label: string;
  required?: boolean;
  error?: string;
  /** Précision affichée sous le champ : sert à expliquer un choix métier peu évident. */
  hint?: string;
  children: React.ReactNode;
  className?: string;
}) {
  const auto = useId();
  const enfants = Children.toArray(children);
  const rang = enfants.findIndex(estChamp);
  const champ = rang >= 0 ? (enfants[rang] as React.ReactElement<Record<string, unknown>>) : null;
  const id = (champ?.props.id as string | undefined) ?? auto;
  const aideId = error || hint ? `${id}-aide` : undefined;
  if (champ) {
    enfants[rang] = cloneElement(champ, {
      id,
      ...(aideId && { 'aria-describedby': aideId }),
      ...(required && { 'aria-required': true }),
      ...(error && { 'aria-invalid': true }),
    });
  }
  const Libelle = champ ? 'label' : 'span';
  return (
    <div className={className} {...(!champ && { role: 'group', 'aria-labelledby': `${id}-label` })}>
      <Libelle id={`${id}-label`} {...(champ && { htmlFor: id })} className="block text-sm font-medium text-gray-700 mb-1">
        {label} {required && <span aria-hidden="true" className="text-red-600">*</span>}
      </Libelle>
      {enfants}
      {hint && !error && <p id={aideId} className="mt-1 text-xs text-gray-500">{hint}</p>}
      {error && <p id={aideId} className="mt-1 text-xs text-red-600">{error}</p>}
    </div>
  );
}

const baseInput =
  'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-[rgb(var(--brand-light))] focus:ring-2 focus:ring-[rgb(var(--brand-light)/0.2)] disabled:bg-gray-50';

/** Hors d'un <Field>, le texte d'invite sert de nom au champ. */
const nomParDefaut = (p: { id?: string; placeholder?: string; 'aria-label'?: string }) =>
  p['aria-label'] ?? (p.id ? undefined : p.placeholder);

export const Input = (props: React.InputHTMLAttributes<HTMLInputElement>) => (
  <input {...props} aria-label={nomParDefaut(props)} className={cn(baseInput, props.className)} />
);

export const Textarea = (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
  <textarea {...props} aria-label={nomParDefaut(props)} className={cn(baseInput, 'min-h-[80px]', props.className)} />
);

export function Select({
  options,
  placeholder,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement> & {
  options: { value: string; label: string }[];
  placeholder?: string;
}) {
  return (
    <select {...props} aria-label={nomParDefaut({ ...props, placeholder })} className={cn(baseInput, 'bg-white', props.className)}>
      {placeholder && <option value="">{placeholder}</option>}
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

export function FormCard({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn('bg-white rounded-xl border border-gray-100 p-6 shadow-sm max-w-3xl', className)}>
      {children}
    </div>
  );
}
