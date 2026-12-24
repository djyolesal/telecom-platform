'use client';

import { Suspense } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Fuel, AlertTriangle, Droplet, Banknote, History, Truck } from 'lucide-react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { PageHeader } from '@/components/shared/PageHeader';
import { FilterBar } from '@/components/shared/FilterBar';
import { StatCard } from '@/components/shared/StatCard';
import { DataTable, Column } from '@/components/shared/DataTable';
import { ButtonLink, Pastille } from '@/components/shared/Button';
import { Loading, EmptyState, ErrorState } from '@/components/shared/states';
import { NiveauCuveBadge, NiveauStockBadge } from '@/components/shared/Badge';
import { regionOptions } from '@/lib/constants';
import { compter, fmtNumber, fmtDate } from '@/lib/utils';
import { useFiltresUrl } from '@/lib/hooks/useFiltresUrl';

interface SiteStock {
  siteId: string;
  code: string;
  nom: string;
  region: string;
  /** Estimé aujourd'hui si `estime`, sinon dernier stock connu. */
  stockLitres: number;
  estime: boolean;
  /** Dernier stock connu : mesure, plus les livraisons et mouvements depuis. */
  stockConnu: number | null;
  /** Faux = aucun relevé connu : « - », jamais « 0 L ». */
  mesure: boolean;
  /** Date du dernier événement qui a bougé ce stock (relevé ou livraison). */
  dateStock: string | null;
  ageJours: number | null;
  /** Mesure trop ancienne pour décrire l'état d'aujourd'hui. */
  perimee: boolean;
  litresMois: number;
  coutMoisFCFA: number | null;
  autonomieJours: number | null;
  /** Litres sous le robinet de sortie, inutilisables ; null si le stock n'est pas estimé. */
  fondCuve: number | null;
  niveauCuve: 'SOUS_ROBINET' | 'SOUS_RESERVE' | null;
  niveauAlerte: string;
  /** Saisies encore à vérifier sur ce site (contrôle de vraisemblance). */
  saisiesSignalees: { nb: number; codes: string[] } | null;
}

const ORDRE: Record<string, number> = { VIDE: 0, CRITIQUE: 1, FAIBLE: 2, OK: 3, NA: 4 };

// Niveau dans l'URL : le tableau de bord ouvre cette liste déjà filtrée, et
// revenir d'une fiche ne perd pas le choix.
const FILTRES_DEFAUT = { region: '', niveau: '' };
const NIVEAUX: { value: string; label: string; niveaux: string[] | null }[] = [
  { value: 'ALERTE', label: 'Vides et critiques', niveaux: ['VIDE', 'CRITIQUE'] },
  { value: 'VIDE', label: 'Vides', niveaux: ['VIDE'] },
  { value: 'CRITIQUE', label: 'Critiques', niveaux: ['CRITIQUE'] },
  { value: 'FAIBLE', label: 'Faibles', niveaux: ['FAIBLE'] },
  { value: 'OK', label: 'OK', niveaux: ['OK'] },
  { value: '', label: 'Tous', niveaux: null },
];

function StockCarburantPageInner() {
  const { valeurs, appliquer } = useFiltresUrl(FILTRES_DEFAUT);
  const { region } = valeurs;
  const choix = NIVEAUX.find((n) => n.value === valeurs.niveau) ?? NIVEAUX[NIVEAUX.length - 1];
  // Compte prestataire (ma-societe non nul) : la chaîne d'approvisionnement
  // (bons de commande) est interne - le bouton ne doit pas apparaître.
  const { data: maSociete } = useQuery({
    queryKey: ['ma-societe'],
    queryFn: () => api.get('/ma-societe').then((r) => r.data.data as { nom: string } | null),
    staleTime: 10 * 60_000,
  });

  const { data, isLoading, isError } = useQuery({
    queryKey: ['stock', region],
    queryFn: () => api.get('/rapports/stock-carburant', { params: { region: region || undefined } }).then((r) => r.data.data),
    placeholderData: keepPreviousData,
  });

  if (isLoading) return <Loading />;
  // Sans réponse, pas de zéros : « 0 site vide » serait faux.
  if (isError && !data) return <ErrorState message="Le stock n'a pas pu être chargé." />;
  const resume = data?.resume ?? {};
  const tousSites: SiteStock[] = data?.sites ?? [];
  const duNiveau = (n: string[] | null) => (n ? tousSites.filter((s) => n.includes(s.niveauAlerte)) : tousSites);
  const sites = [...duNiveau(choix.niveaux)].sort((a, b) => (ORDRE[a.niveauAlerte] ?? 9) - (ORDRE[b.niveauAlerte] ?? 9) || a.stockLitres - b.stockLitres);

  const columns: Column<SiteStock>[] = [
    { key: 'code', header: 'Site', render: (s) => <span className="font-medium text-gray-800">{s.nom}</span> },
    { key: 'region', header: 'Région' },
    {
      key: 'stockLitres', header: 'Stock estimé (L)', align: 'right',
      render: (s) => s.mesure
        ? (
          <span title={s.estime ? `Dernier stock connu, moins la consommation écoulée depuis. Gasoil sous le robinet, inutilisable : ${fmtNumber(s.fondCuve)} L` : 'Dernier stock connu : pas de mesure assez récente pour estimer celui d’aujourd’hui'}>
            {fmtNumber(Math.round(s.stockLitres))}
            {s.niveauCuve && <span className="block whitespace-nowrap"><NiveauCuveBadge value={s.niveauCuve} /></span>}
            {!s.estime && <span className="block whitespace-nowrap text-xs text-gray-500">non estimé</span>}
          </span>
        )
        : <span className="text-gray-500" title="Aucun relevé de cuve sur ce site : le stock est inconnu, pas nul.">-</span>,
    },
    { key: 'stockConnu', header: 'Dernier connu (L)', align: 'right', render: (s) => (s.stockConnu != null ? fmtNumber(s.stockConnu) : '-') },
    {
      // LA FRAÎCHEUR FAIT PARTIE DU CHIFFRE. Un niveau relevé il y a six mois
      // reste la dernière mesure connue, mais ce n'est pas l'état du jour -
      // et c'est pourtant sur lui que reposent l'autonomie et l'alerte.
      key: 'dateStock', header: 'Connu le', align: 'right',
      render: (s) => !s.dateStock
        ? <span className="text-gray-500">-</span>
        : (
          <span className={`whitespace-nowrap text-xs ${s.perimee ? 'font-semibold text-amber-700' : 'text-gray-500'}`}
            title={s.perimee ? 'Mesure trop ancienne : l’estimation est à vérifier sur place.' : undefined}>
            {fmtDate(s.dateStock)}{s.ageJours != null && <span className="ml-1 text-gray-500">({s.ageJours} j)</span>}
          </span>
        ),
    },
    { key: 'autonomieJours', header: 'Autonomie', align: 'right', render: (s) => (s.autonomieJours != null ? `${s.autonomieJours} j` : '-') },
    // Théorique assumé : budget mensuel (formule kVA). L'autonomie, elle, vient
    // de la conso réelle du site, comme sur « Réapprovisionnement ».
    { key: 'litresMois', header: 'Conso/mois théorique (L)', align: 'right', render: (s) => fmtNumber(s.litresMois) },
    { key: 'coutMoisFCFA', header: 'Coût/mois (FCFA)', align: 'right', render: (s) => (s.coutMoisFCFA != null ? fmtNumber(s.coutMoisFCFA) : '-') },
    { key: 'niveauAlerte', header: 'Niveau', align: 'center', render: (s) => <NiveauStockBadge value={s.niveauAlerte} /> },
    {
      // Ce stock DÉCOULE de la dernière jauge. Si c'est elle qui est signalée,
      // il faut le savoir avant d'envoyer un camion - ou de n'en envoyer aucun.
      key: 'saisies', header: 'Saisies', align: 'center',
      render: (s) => s.saisiesSignalees
        ? (
          <Link href={`/supervision/anomalies?site_id=${s.siteId}`}
            className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800 hover:bg-amber-200"
            title={`${s.saisiesSignalees.nb} saisie(s) à vérifier sur ce site : le stock affiché en découle.`}>
            <AlertTriangle size={11} /> {s.saisiesSignalees.nb}
          </Link>
        )
        : <span className="text-gray-500">-</span>,
    },
  ];

  return (
    <div>
      <PageHeader
        title="Stock carburant"
        subtitle="Vue globale du parc et alertes d'autonomie"
        actions={
          <>
            {!maSociete && <ButtonLink href="/carburant/commandes" variant="secondary" icon={Truck}>Approvisionnement</ButtonLink>}
            <ButtonLink href="/carburant/depotages" variant="secondary" icon={History}>Dépotages</ButtonLink>
          </>
        }
      />

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
        <StatCard title="Dernier stock connu" value={`${fmtNumber(Math.round((resume.totalLitres ?? 0) / 1000))}k L`}
          subtitle={resume.nbSites
            ? `${resume.nbSitesMesures ?? 0} / ${resume.nbSites} mesurés${resume.nbSitesPerimes ? ` · ${resume.nbSitesPerimes} périmés` : ''}`
            : undefined}
          icon={Fuel} color="bg-[rgb(var(--accent))]" />
        <StatCard title="Conso parc" value={`${fmtNumber(Math.round((resume.totalLitresMois ?? 0) / 1000))}k L/mois`} icon={Droplet} color="bg-[rgb(var(--brand-light))]" />
        {/* Coût masqué côté serveur pour les comptes prestataires : « - », pas « 0 M ». */}
        <StatCard title="Coût mensuel" value={resume.totalCoutMoisFCFA == null ? '-' : `${fmtNumber(Math.round(resume.totalCoutMoisFCFA / 1_000_000))} M`} subtitle="FCFA/mois" icon={Banknote} color="bg-[rgb(var(--brand))]" />
        <StatCard title="Sites en alerte" value={(resume.nbSitesVides ?? 0) + (resume.nbSitesCritiques ?? 0)}
          subtitle={resume.nbSitesSaisiesSignalees ? `${resume.nbSitesFaibles ?? 0} faibles · ${resume.nbSitesSaisiesSignalees} à saisies signalées` : `${resume.nbSitesFaibles ?? 0} faibles`}
          icon={AlertTriangle} color="bg-red-500" />
      </div>

      {/* Une liste qui rétrécit sans explication se lit comme une perte de
          données : on dit ce qui n'y figure pas, et pourquoi. */}
      {resume.nbSitesHorsPerimetre > 0 && (
        <p className="mb-3 text-xs text-gray-500">
          {resume.nbSitesHorsPerimetre} site(s) sans groupe électrogène ni cuve ne figurent pas ici : ils n&apos;ont pas de stock à suivre.
        </p>
      )}

      <p className="mb-3 text-xs text-gray-500">
        L&apos;autonomie et le niveau partent du stock estimé aujourd&apos;hui : dernier stock connu moins la consommation depuis. Le gasoil sous le robinet de sortie n&apos;est pas compté dans l&apos;autonomie : une cuve descendue à ce niveau est classée vide, et critique dès qu&apos;elle passe sous la réserve minimale. Même calcul que « Réapprovisionnement ».
      </p>

      <div className="flex flex-wrap items-start justify-between gap-x-4">
        <div role="group" aria-label="Niveau de stock" className="mb-4 flex flex-wrap items-center gap-2">
          <span className="text-sm text-gray-600">Niveau :</span>
          {NIVEAUX.map((n) => {
            const actif = n.value === choix.value;
            return (
              <Pastille actif={actif} key={n.value} onClick={() => appliquer({ niveau: n.value })}>
                {n.label} ({duNiveau(n.niveaux).length})
              </Pastille>
            );
          })}
        </div>
        <FilterBar filters={[
          { key: 'region', label: 'Toutes régions', value: region, options: regionOptions, onChange: (v) => appliquer({ region: v }) },
        ]} />
      </div>

      {sites.length === 0 ? <EmptyState title="Aucun site" /> : <DataTable compte={compter(sites.length, 'site')} columns={columns} data={sites} maxHeight="65vh" rowKey={(s) => s.siteId} />}
    </div>
  );
}

/** Filtres dans l'URL (useFiltresUrl) : Next exige une frontière Suspense. */
export default function StockCarburantPage() {
  return <Suspense fallback={<Loading />}><StockCarburantPageInner /></Suspense>;
}
