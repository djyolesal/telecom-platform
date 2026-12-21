'use client';

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { signIn } from 'next-auth/react';
import { Loader2, LogIn, AlertCircle } from 'lucide-react';
import { LogoIcon, LogoWordmark } from '@/components/shared/Logo';

function LoginForm() {
  const params = useSearchParams();
  // Anti open-redirect : on n'accepte qu'un chemin interne (commençant par « / »
  // et pas « // »), jamais une URL absolue vers un site tiers (hameçonnage).
  const rawCallback = params.get('callbackUrl') || '/dashboard';
  const callbackUrl = /^\/(?!\/)/.test(rawCallback) ? rawCallback : '/dashboard';

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  // ── Finalisation de la déconnexion ────────────────────────────────────────
  // Auth.js re-signe le cookie de session à CHAQUE lecture de /api/auth/session.
  // Une lecture partie AVANT la déconnexion peut donc RESSUSCITER le cookie
  // après son expiration (course perdue d'avance côté client). Ici, la boucle
  // se referme sans course : si la session a survécu à une déconnexion
  // (`?deconnexion=1`), on re-tue et on recharge - événementiel, pas de délai
  // arbitraire. Au rechargement, la session est réellement morte.
  const deconnexionEnCours = params.has('deconnexion');
  useEffect(() => {
    if (!deconnexionEnCours) return;
    let annule = false;
    (async () => {
      // On ne quitte cette page qu'avec une session VÉRIFIÉE morte - sans
      // condition de statut : gater sur useSession ratait la résurrection
      // tardive (lecture initiale « morte », cookie ressuscité juste après).
      // Boucle tuer → laisser retomber les lectures en vol → sonder, sortie
      // sur DEUX sondes mortes consécutives (les lectures lentes n'ont ainsi
      // plus de fenêtre). La sonde part sans cookie : elle ne ressuscite rien.
      let mortes = 0;
      for (let i = 0; i < 12 && !annule; i++) {
        try { await fetch('/api/auth/deconnexion', { method: 'POST' }); } catch { /* re-tentée au tour suivant */ }
        await new Promise((r) => setTimeout(r, 400));
        try {
          const s = await fetch('/api/auth/session').then((r) => r.json());
          mortes = !s || !s.user ? mortes + 1 : 0;
          if (mortes >= 2) { window.location.replace('/login'); return; }
        } catch { /* réseau : on réessaie */ }
      }
      if (!annule) window.location.replace('/login');
    })();
    return () => { annule = true; };
  }, [deconnexionEnCours]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);

    const res = await signIn('credentials', { email, password, redirect: false });

    setLoading(false);
    if (res?.error) {
      // Le code vient de `authorize` : ne JAMAIS annoncer « mot de passe
      // incorrect » quand la cause est ailleurs (API tombée, limiteur...).
      setError(MESSAGES_ECHEC[res.code ?? ''] ?? 'Email ou mot de passe incorrect');
    } else {
      // Navigation COMPLÈTE (pas router.push) : après un signIn sans
      // rechargement, la session du SessionProvider n'est pas propagée
      // immédiatement - le menu et les pages qui lisent le rôle côté client
      // partaient avec un rôle vide (un transporteur voyait le tableau de bord
      // général). Un vrai chargement repart du cookie, session à jour partout.
      window.location.assign(callbackUrl);
    }
  }

  return (
    <div className="bg-white rounded-2xl shadow-2xl p-8">
      <div className="text-center mb-8">
        <div className="mb-3 flex justify-center"><LogoIcon size={56} /></div>
        <h1 className="text-2xl font-bold text-[rgb(var(--brand))]"><LogoWordmark /></h1>
        <p className="text-sm text-gray-500 mt-1">Exploitation &amp; Maintenance · Operations Services</p>
      </div>

      {error && (
        <div className="mb-4 flex items-center gap-2 rounded-lg bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700">
          <AlertCircle size={16} />
          {error}
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label id="champ-email-label" htmlFor="champ-email" className="block text-sm font-medium text-gray-700 mb-1">Email</label>
          <input id="champ-email"
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="username"
            className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm focus:border-[rgb(var(--brand-light))] focus:ring-2 focus:ring-[rgb(var(--brand-light)/0.2)]"
            placeholder="vous@telecom.tg"
          />
        </div>

        <div>
          <label id="champ-mot-de-passe-label" htmlFor="champ-mot-de-passe" className="block text-sm font-medium text-gray-700 mb-1">Mot de passe</label>
          <input id="champ-mot-de-passe"
            type="password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm focus:border-[rgb(var(--brand-light))] focus:ring-2 focus:ring-[rgb(var(--brand-light)/0.2)]"
            placeholder="••••••••"
          />
        </div>

        <div className="flex justify-end">
          <Link href="/forgot-password" className="text-xs text-[rgb(var(--brand-light))] hover:underline">
            Mot de passe oublié ?
          </Link>
        </div>

        <button
          type="submit"
          disabled={loading}
          className="w-full flex items-center justify-center gap-2 rounded-lg bg-[rgb(var(--brand))] px-4 py-2.5 text-sm font-medium text-white hover:bg-[rgb(var(--brand-light))] transition-colors disabled:opacity-60"
        >
          {loading ? <Loader2 size={16} className="animate-spin" /> : <LogIn size={16} />}
          {loading ? 'Connexion...' : 'Se connecter'}
        </button>
      </form>

      <p className="mt-6 text-center text-xs text-gray-500">
        Accès réservé au personnel autorisé
      </p>
      {/* Même version que la barre latérale (figée au build depuis package.json) :
          visible AVANT connexion - le support peut demander « quelle version
          vois-tu ? » à un utilisateur qui n'arrive justement pas à se connecter. */}
      <p className="mt-1 text-center text-xs text-gray-500">
        v{process.env.NEXT_PUBLIC_APP_VERSION}
      </p>
    </div>
  );
}

/** Messages d'échec de connexion, par code remonté par `authorize`. */
const MESSAGES_ECHEC: Record<string, string> = {
  api_injoignable:
    "Le serveur d'application ne répond pas. Vos identifiants n'ont pas pu être vérifiés - prévenez l'administrateur (ce n'est pas votre mot de passe).",
  trop_de_tentatives:
    'Trop de tentatives de connexion. Patientez quelques minutes avant de réessayer.',
  acces_refuse:
    "Connexion refusée pour ce compte sur le portail web. Contactez votre administrateur.",
  erreur_serveur:
    "Erreur du serveur d'authentification. Réessayez dans un instant, puis prévenez l'administrateur.",
};

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="bg-white rounded-2xl shadow-2xl p-8 text-center text-sm text-gray-500">Chargement…</div>}>
      <LoginForm />
    </Suspense>
  );
}
