'use client';

import { useTitrePage } from '@/lib/hooks/useTitrePage';
import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer } from 'recharts';
import { useSession } from 'next-auth/react';
import { Fuel, X } from 'lucide-react';
import { api } from '@/lib/api';
import { POWER_CONFIGS } from '@/lib/constants';
import { ErrorState } from '@/components/shared/states';
import { ATraiter, EtatDuParc } from './ATraiter';
import { useSupervisionSocket, StockUpdatedEvent } from '@/lib/hooks/useSupervisionSocket';
import { BoutonIcone } from '@/components/shared/Button';

/** Vignette temps réel du dernier dépotage (photo + site + volume). */
function LiveDepotageCard({ e, onClose }: { e: StockUpdatedEvent; onClose: () => void }) {
  const router = useRouter();
  return (
    <div className="fixed bottom-4 right-4 z-50 w-72 rounded-xl border border-gray-200 bg-white shadow-xl overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2 bg-[rgb(var(--accent))] text-white text-xs font-semibold">
        <span className="inline-flex items-center gap-1"><Fuel size={13} /> Dépotage en direct</span>
        <BoutonIcone label="Fermer" icon={X} onClick={onClose} />
      </div>
      <button onClick={() => router.push(`/carburant/${e.depotageId}`)} className="block w-full text-left hover:bg-gray-50">
        {e.photoUrl && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={e.photoUrl} alt="Dépotage" className="h-32 w-full object-cover" />
        )}
        <div className="p-3">
          <p className="text-sm font-semibold text-gray-800">{e.siteNom ?? 'Site'}</p>
          <p className="text-xs text-gray-500">
            {Math.round(Number(e.volumeLitres ?? 0)).toLocaleString('fr-FR')} L livrés
            {e.stockApresLitres != null ? ` · stock ${Math.round(Number(e.stockApresLitres)).toLocaleString('fr-FR')} L` : ''}
          </p>
        </div>
      </button>
    </div>
  );
}


/**
 * Aiguillage par rôle. Le TRANSPORTEUR (prestataire externe) n'a pas accès aux
 * agrégats du parc : /rapports/dashboard lui est fermé côté API et le canal
 * supervision lui est refusé. On rend donc un tableau de bord distinct, bâti
 * sur ses seuls chargements - au lieu de le laisser tomber sur « Accès refusé ».
 * On attend que la session soit chargée : sinon le rôle est vide une fraction de
 * seconde et la requête interdite partirait quand même (403 dans la console).
 */
export function DashboardInterne() {
  useTitrePage('Tableau de bord');
  const { data: session } = useSession();
  const role = (session?.user as { role?: string })?.role ?? '';
  const { data: parc } = useParcPrestataires();
  const { data: dashData, isLoading } = useQuery({
    queryKey: ['dashboard'],
    queryFn: () => api.get('/rapports/dashboard').then(r => r.data.data),
    refetchInterval: 60_000,
    // staleTime aligné : sans lui, chaque tick refait un aller-retour réseau
    // même si la donnée vient d'arriver (endpoints agrégés coûteux).
    staleTime: 60_000, // Refresh toutes les minutes
  });

  // Écoute WebSocket pour mises à jour en temps réel + vignette dépotage.
  const [live, setLive] = useState<StockUpdatedEvent | null>(null);
  useSupervisionSocket({ onStockUpdated: (e) => setLive(e) });
  useEffect(() => {
    if (!live) return;
    const t = setTimeout(() => setLive(null), 12_000);
    return () => clearTimeout(t);
  }, [live]);

  if (isLoading) return (
    <div className="space-y-6 animate-pulse">
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        <div className="h-52 bg-gray-200 rounded-xl xl:col-span-2" />
        <div className="h-52 bg-gray-200 rounded-xl" />
      </div>
      <div className="grid grid-cols-2 gap-6">
        <div className="h-72 bg-gray-200 rounded-xl" />
        <div className="h-72 bg-gray-200 rounded-xl" />
      </div>
    </div>
  );

  // Sans réponse, on ne montre pas des zéros : « 0 site à ravitailler » serait faux.
  if (!dashData) return <ErrorState message="Le tableau de bord n'a pas pu être chargé." />;
  const d = dashData;
  // Toutes les configurations du référentiel : une liste écrite à la main ici
  // avait oublié « Hybride CEET+GE », et le total ne correspondait plus au parc.
  const parConfig = (d.parPowerConfig ?? {}) as Record<string, number>;
  const configs = POWER_CONFIGS
    .map((c) => ({ nom: c.label, valeur: Number(parConfig[c.value] || 0) }))
    .sort((x, y) => y.valeur - x.valeur);
  const totalConfigs = configs.reduce((t, c) => t + c.valeur, 0);
  const maxConfig = Math.max(...configs.map((c) => c.valeur), 1);

  return (
    <div className="space-y-6">
      {live && <LiveDepotageCard e={live} onClose={() => setLive(null)} />}

      <ATraiter d={d} role={role} coupesParSociete={parc?.prestataires ?? []} />
      <EtatDuParc d={d} role={role} />

      {/* ── Graphiques ── */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <div className="bg-white rounded-xl border border-gray-100 p-5 shadow-sm">
          <h3 className="font-semibold text-gray-700 mb-4 text-sm">Consommation mensuelle, groupe et CEET (kWh)</h3>
          {!(d.consoMensuelle?.some((m: { ge?: number; ceet?: number }) => (m.ge ?? 0) + (m.ceet ?? 0) > 0)) ? (
            <p className="flex h-[220px] items-center justify-center text-sm text-gray-500">Aucune consommation enregistrée sur la période.</p>
          ) : (
          <ResponsiveContainer width="100%" height={220}>
            <BarChart data={d.consoMensuelle || []}>
              <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" />
              <XAxis dataKey="mois" tick={{ fontSize: 12 }} />
              <YAxis tick={{ fontSize: 12 }} />
              <Tooltip formatter={(v) => [`${Number(v).toLocaleString('fr-FR')} kWh`]} />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Bar dataKey="ge" fill="rgb(var(--brand))" name="GE" radius={[3,3,0,0]} />
              <Bar dataKey="ceet" fill="rgb(var(--accent))" name="CEET" radius={[3,3,0,0]} />
            </BarChart>
          </ResponsiveContainer>
          )}
        </div>

        <div className="bg-white rounded-xl border border-gray-100 p-5 shadow-sm">
          <h3 className="font-semibold text-gray-700 mb-1 text-sm">Répartition configuration énergie</h3>
          <p className="mb-4 text-xs text-gray-500">{totalConfigs.toLocaleString('fr-FR')} sites actifs</p>
          {/* Barres triées plutôt qu'un camembert : six parts, dont deux minces,
              s'y comparaient mal, et chaque part ne tenait que par sa couleur. */}
          <ul className="space-y-3">
            {configs.map((c) => (
              <li key={c.nom} className="flex items-center gap-3 text-sm">
                <span className="w-36 flex-shrink-0 text-gray-700">{c.nom}</span>
                <span className="h-4 flex-1" aria-hidden="true">
                  <span className="block h-full rounded-r bg-[rgb(var(--brand-light))]" style={{ width: `${(c.valeur / maxConfig) * 100}%` }} />
                </span>
                <span className="w-24 flex-shrink-0 text-right tabular-nums text-gray-800">
                  <b>{c.valeur.toLocaleString('fr-FR')}</b>
                  <span className="ml-1.5 text-xs text-gray-500">{totalConfigs ? Math.round((c.valeur / totalConfigs) * 100) : 0} %</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <ParcParPrestataire />

      {/* ── Stock par région ── */}
      <div className="bg-white rounded-xl border border-gray-100 p-5 shadow-sm">
        <h3 className="font-semibold text-gray-700 mb-4 text-sm">Stock carburant par région (L)</h3>
        <ResponsiveContainer width="100%" height={220}>
          <BarChart data={d.stockParRegion || []} layout="vertical">
            <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" />
            <XAxis type="number" tick={{ fontSize: 12 }} tickFormatter={v => `${(v/1000).toFixed(0)}k`} />
            <YAxis dataKey="region" type="category" tick={{ fontSize: 12 }} width={80} />
            <Tooltip formatter={v => [`${Number(v).toLocaleString('fr-FR')} L`]} />
            <Bar dataKey="stock" fill="rgb(var(--brand-light))" radius={[0,3,3,0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

// ── Parc par prestataire ────────────────────────────────────────────────────
// Nombre de sites couverts par chaque société, avec l'état du moment : combien
// sont actuellement en coupure site entier. Réservé aux internes - pour un
// compte prestataire l'API répond 403 et le bloc ne s'affiche pas.

const useParcPrestataires = () => useQuery({
  queryKey: ['parc-prestataires'],
  queryFn: () => api.get('/rapports/parc-prestataires').then((r) => r.data.data as {
    prestataires: { nom: string; nbSites: number; sitesCoupes: number }[];
    sitesNonAffectes: number;
  }),
  refetchInterval: 120_000,
  retry: false,
});

function ParcParPrestataire() {
  const { data, isError } = useParcPrestataires();
  if (isError || !data || data.prestataires.length === 0) return null;
  const max = Math.max(...data.prestataires.map((p) => p.nbSites), 1);

  return (
    <div className="bg-white rounded-xl border border-gray-100 p-5 shadow-sm">
      <h3 className="font-semibold text-gray-700 mb-1 text-sm">Parc par prestataire</h3>
      <p className="mb-4 text-xs text-gray-500">Sites couverts par société - en rouge, ceux actuellement en coupure site entier.</p>
      <div className="space-y-2.5">
        {data.prestataires.map((p) => (
          <div key={p.nom} className="flex items-center gap-3">
            <span className="w-40 truncate text-sm font-medium text-gray-700" title={p.nom}>{p.nom}</span>
            <div className="h-4 flex-1 overflow-hidden rounded bg-gray-100">
              <div className="flex h-full" style={{ width: `${(p.nbSites / max) * 100}%` }}>
                <div className="h-full bg-[#C0392B]" style={{ width: `${p.nbSites ? (p.sitesCoupes / p.nbSites) * 100 : 0}%` }} />
                <div className="h-full flex-1 bg-[rgb(var(--brand-light))]" />
              </div>
            </div>
            <span className="w-40 flex-shrink-0 whitespace-nowrap text-right text-sm tabular-nums text-gray-700">
              <b>{p.nbSites}</b> sites
              {p.sitesCoupes > 0 && <span className="ml-1.5 rounded-full bg-red-50 px-1.5 py-0.5 text-xs font-bold text-red-700">{p.sitesCoupes} coupé(s)</span>}
            </span>
          </div>
        ))}
        {data.sitesNonAffectes > 0 && (
          <p className="pt-1 text-xs font-medium text-amber-700">
            {data.sitesNonAffectes} site(s) actif(s) sans lot - à affecter (Administration → Lots).
          </p>
        )}
      </div>
    </div>
  );
}
