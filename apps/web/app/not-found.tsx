import Link from 'next/link';
import { LogoIcon } from '@/components/shared/Logo';

export const metadata = { title: 'Page introuvable - E&M OpS' };

/** Adresse inconnue : la page d'origine de Next est en anglais et sans issue. */
export default function PageIntrouvable() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center p-6 text-center">
      <LogoIcon size={56} />
      <h1 className="mt-5 text-2xl font-bold text-gray-800">Page introuvable</h1>
      <p className="mt-2 max-w-sm text-sm text-gray-600">
        Cette adresse n&apos;existe pas ou n&apos;existe plus. Vérifiez le lien, ou repartez du tableau de bord.
      </p>
      <Link href="/dashboard" className="mt-6 rounded-lg bg-[rgb(var(--brand))] px-4 py-2.5 text-sm font-medium text-white hover:bg-[rgb(var(--brand-light))]">
        Aller au tableau de bord
      </Link>
    </main>
  );
}
