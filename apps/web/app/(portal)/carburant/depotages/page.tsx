'use client';

import { useEffect, useState, Suspense } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { Camera } from 'lucide-react';
import { api } from '@/lib/api';
import { useFiltresUrl } from '@/lib/hooks/useFiltresUrl';
import { MenuExport } from '@/components/shared/MenuExport';
import { PageHeader } from '@/components/shared/PageHeader';
import { FilterBar } from '@/components/shared/FilterBar';
import { DataTable, Column } from '@/components/shared/DataTable';
import { Pagination, PaginationMeta, compteListe } from '@/components/shared/Pagination';
import { TableSkeleton, EmptyState, ErrorState } from '@/components/shared/states';
import { useDebounce } from '@/lib/hooks/useDebounce';
import { fmtNumber, fmtDate } from '@/lib/utils';

import { useColonnesOptionnelles } from '@/lib/hooks/useColonnesOptionnelles';
import { BoutonTexte } from '@/components/shared/Button';

interface Depotage {
  id: string;
  reference?: string | null;
  dateDepotage: string;
  volumeLitres: number;
  stockApresLitres?: number;
  ecartLivraisonLitres?: number | null;
  fournisseur?: string;
  photoCount?: number;
  numeroBonLivraison?: string | null;
  stockAvantLitres?: number | null;
  coutTotal?: number | null;
  technicien?: { nom: string; prenom: string } | null;
  site?: { code: string; nom: string; region: string };
}

const FILTRES_DEFAUT = { page: '1', search: '' };

function DepotagesPageInner() {
  // L'export est refusé au TECHNICIEN (rbac serveur) : bouton masqué.
  const { data: sessionExp } = useSession();
  const roleExport = (sessionExp?.user as { role?: string })?.role ?? '';
  const router = useRouter();
  const searchParams = useSearchParams();
  const siteId = searchParams.get('site_id') || undefined;
  // Page dans l'URL : ouvrir une fiche puis revenir ne doit pas ramener page 1 ni effacer la recherche.
  const { valeurs, appliquer } = useFiltresUrl(FILTRES_DEFAUT);
  const page = Number(valeurs.page) || 1;
  const setPage = (p: number) => appliquer({ page: String(p) });
  const [recherche, setRecherche] = useState(valeurs.search);
  const debounced = useDebounce(recherche);
  // Saisie locale ; seule sa version debouncée rejoint l'URL.
  useEffect(() => {
    if (debounced !== valeurs.search) appliquer({ search: debounced, page: '1' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);

  const { data, isLoading, isError } = useQuery({
    queryKey: ['depotages', { page, debounced, siteId }],
    queryFn: () => api.get('/depotages', { params: { page, limit: 20, search: debounced || undefined, site_id: siteId } }).then((r) => r.data),
  });

  const rows: Depotage[] = data?.data ?? [];
  const meta: PaginationMeta | undefined = data?.meta;
  const colonnesOptionnelles = useColonnesOptionnelles<Depotage>('depotages');

  const columns: Column<Depotage>[] = [
    { key: 'reference', exportKey: 'reference', header: 'Réf.', render: (x: { reference?: string | null }) => <span className="font-mono text-xs text-gray-500">{x.reference ?? '-'}</span> },
    { key: 'site', header: 'Site', render: (d) => <span className="font-medium text-gray-800">{d.site?.nom ?? "-"}</span> },
    { key: 'dateDepotage', header: 'Date', render: (d) => fmtDate(d.dateDepotage) },
    { key: 'volumeLitres', exportKey: 'volume', header: 'Volume (L)', align: 'right', render: (d) => fmtNumber(Number(d.volumeLitres)) },
    { key: 'stockApresLitres', header: 'Stock après (L)', align: 'right', render: (d) => (d.stockApresLitres != null ? fmtNumber(Number(d.stockApresLitres)) : '-') },
    {
      key: 'ecartLivraisonLitres', exportKey: 'ecartLiv',
      header: 'Écart livr. (L)',
      align: 'right',
      render: (d) => {
        if (d.ecartLivraisonLitres == null) return '-';
        const v = Number(d.ecartLivraisonLitres);
        const color = Math.abs(v) < 1 ? 'text-emerald-700' : v < 0 ? 'text-red-600' : 'text-amber-700';
        return <span className={color}>{`${v > 0 ? '+' : ''}${fmtNumber(v)}`}</span>;
      },
    },
    { key: 'fournisseur', header: 'Fournisseur', render: (d) => d.fournisseur || '-' },
    {
      key: 'photoCount',
      header: 'Photos',
      align: 'center',
      render: (d) =>
        d.photoCount && d.photoCount > 0 ? (
          <span className="inline-flex items-center gap-1 text-gray-600"><Camera size={14} /> {d.photoCount}</span>
        ) : (
          <span className="text-gray-500">-</span>
        ),
    },
    ...colonnesOptionnelles,
  ];

  return (
    <div>
      <PageHeader
        title="Dépotages carburant"
        subtitle="Historique des livraisons de gasoil"
        backHref="/carburant/stock"
        actions={roleExport !== 'TECHNICIEN'
          // L'export suit la recherche et le filtre de site : un fichier qui
          // ignore ce que l'écran montre n'est pas le même document.
          ? <MenuExport nb={meta?.total} quoi={['dépotage', 'dépotages']} base="/depotages/export" name="depotages"
              query={[debounced ? `search=${encodeURIComponent(debounced)}` : '', siteId ? `site_id=${siteId}` : '']
                .filter(Boolean).join('&')} />
          : undefined}
      />

      {/* La recherche porte sur TOUT le registre, pas sur la page affichée :
          elle part au serveur et la pagination se recalcule. */}
      <FilterBar search={recherche} onSearch={setRecherche}
        searchPlaceholder="Rechercher (site, référence, n° BL, fournisseur)…" />

      {siteId && (
        <div className="mb-3 flex items-center gap-2 text-sm text-blue-700">
          <span>Filtré sur le site sélectionné{rows[0]?.site ? ` (${rows[0].site.nom})` : ''}.</span>
          <BoutonTexte className="text-[length:inherit] underline hover:no-underline" onClick={() => router.push('/carburant/depotages')}>Voir tous les dépotages</BoutonTexte>
        </div>
      )}

      {isLoading ? (
        <TableSkeleton cols={7} />
      ) : isError ? (
        <ErrorState />
      ) : rows.length === 0 ? (
        <EmptyState title="Aucun dépotage" />
      ) : (
        <>
          <DataTable compte={compteListe(meta, 'dépotage')} columns={columns} data={rows} maxHeight="65vh" rowHref={(d) => `/carburant/${d.id}`} />
          <Pagination meta={meta} onChange={setPage} />
        </>
      )}
    </div>
  );
}

export default function DepotagesPage() {
  return (
    <Suspense fallback={<TableSkeleton cols={7} />}>
      <DepotagesPageInner />
    </Suspense>
  );
}
