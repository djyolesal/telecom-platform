'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ShieldCheck, ShieldAlert, CalendarRange, WifiOff } from 'lucide-react';
import { api } from '@/lib/api';
import { PageHeader } from '@/components/shared/PageHeader';
import { MenuExport } from '@/components/shared/MenuExport';
import { DataTable, Column } from '@/components/shared/DataTable';
import { Loading, ErrorState, EmptyState } from '@/components/shared/states';
import { Select } from '@/components/shared/Form';
import { StatCard } from '@/components/shared/StatCard';
import { useOptionsZones } from '@/lib/zones';

interface MesureArcep {
  dr1: number; dr1Conforme: boolean;
  joursDepassement: number; dr2Conforme: boolean;
  pireJour: string | null; pireJourMinutes: number; totalMinutes: number;
  conforme: boolean;
}
interface LigneArcep extends MesureArcep {
  siteId: string; code: string; nom: string; region: string;
  /** Mêmes indicateurs, détections automatiques non adoptées incluses. */
  reel: MesureArcep;
  /** Conforme officiellement mais PAS en exposition réelle : risque d'audit. */
  ecartVerdict: boolean;
}
interface DataArcep {
  mois: string; moisEnCours: boolean; du: string; au: string; zone: string | null;
  seuils: { dr1Max: number; dr2MaxMinutesParJour: number };
  sitesAnalyses: number; nonConformesDr1: number; nonConformesDr2: number; nonConformes: number;
  detectionsNonAdoptees: number; nonConformesReel: number; sitesEcartVerdict: number;
  lignes: LigneArcep[];
}

const fmtMin = (m: number) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`);

/**
 * Conformité réglementaire ARCEP — arrêté n°005/MENTD/CAB du 12/08/2022 :
 * DR1 (≤ 2 indisponibilités ≥ 1 h par station sur 30 jours) et DR2 (≤ 3 h
 * d'indisponibilité par jour et par station). Anticipe les audits du
 * régulateur : mêmes règles officielles que le rapport de disponibilité.
 */
// Douze derniers mois calendaires (le seuil DR1 est « par mois »).
const MOIS_OPTIONS = (() => {
  const out: { value: string; label: string }[] = [];
  const now = new Date();
  for (let i = 0; i < 12; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const value = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const label = d.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    out.push({ value, label: i === 0 ? `${label} (en cours)` : label });
  }
  return out;
})();

export default function ConformiteArcepPage() {
  const [mois, setMois] = useState(MOIS_OPTIONS[0].value);
  const [seulNonConformes, setSeulNonConformes] = useState(false);
  // Détections automatiques non adoptées : exclues du chiffre officiel, mais
  // bien subies par l'usager — l'ARCEP ne connaît pas le sas d'adoption.
  const [inclureNonAdoptees, setInclureNonAdoptees] = useState(false);
  // Zone de maintenance : la conformité vue par le FME de la zone.
  const [zone, setZone] = useState('');
  const optionsZones = useOptionsZones();

  const { data, isLoading, isError } = useQuery({
    queryKey: ['conformite-arcep', mois, zone],
    queryFn: () => api.get('/rapports/conformite-arcep', { params: { mois, zone_id: zone || undefined } }).then((r) => r.data.data as DataArcep),
  });

  if (isLoading) return <Loading />;
  if (isError || !data) return <ErrorState />;

  const vue = (l: LigneArcep): MesureArcep => (inclureNonAdoptees ? l.reel : l);
  const lignes = seulNonConformes ? data.lignes.filter((l) => !vue(l).conforme) : data.lignes;

  const columns: Column<LigneArcep>[] = [
    { key: 'nom', header: 'Site', render: (l) => <span className="font-medium text-gray-800">{l.nom}</span> },
    { key: 'region', header: 'Région' },
    {
      key: 'dr1', exportKey: 'dr1', header: `DR1 (seuil ≤ ${data.seuils.dr1Max})`, align: 'center',
      render: (l) => {
        const v = vue(l);
        return (
          // Ambre = « approche du seuil » mais TOUJOURS CONFORME : la violation
          // ne commence qu'au-delà de 2 épisodes (3 et plus). L'infobulle le
          // dit pour éviter de lire l'ambre comme une demi-violation.
          <span
            title={v.dr1Conforme
              ? `Conforme : ${v.dr1} épisode(s) ≥ 1 h continu sur le mois - la limite n'est violée qu'au-delà de ${data.seuils.dr1Max}.`
              : `Hors seuil : ${v.dr1} épisodes ≥ 1 h continu sur le mois (plus de ${data.seuils.dr1Max} autorisés).`}
            className={`rounded px-1.5 py-0.5 text-xs font-semibold ${v.dr1Conforme ? (v.dr1 ? 'bg-amber-50 text-amber-700' : 'bg-green-50 text-green-700') : 'bg-red-100 text-red-700'}`}
          >
            {v.dr1} épisode{v.dr1 > 1 ? 's' : ''} ≥ 1 h
          </span>
        );
      },
    },
    {
      key: 'joursDepassement', exportKey: 'jours', header: 'DR2 (jours > 3 h)', align: 'center',
      render: (l) => {
        const v = vue(l);
        return (
          <span className={`rounded px-1.5 py-0.5 text-xs font-semibold ${v.dr2Conforme ? 'bg-green-50 text-green-700' : 'bg-red-100 text-red-700'}`}>
            {v.joursDepassement} jour{v.joursDepassement > 1 ? 's' : ''}
          </span>
        );
      },
    },
    {
      key: 'pireJourMinutes', exportKey: 'pireMin', header: 'Plus longue coupure continue', align: 'right',
      render: (l) => (vue(l).pireJour ? <span className="text-gray-700">{fmtMin(vue(l).pireJourMinutes)} <span className="text-xs text-gray-500">({vue(l).pireJour})</span></span> : '-'),
    },
    { key: 'totalMinutes', exportKey: 'total', header: 'Cumul du mois', align: 'right', render: (l) => <span className="text-gray-500">{vue(l).totalMinutes ? fmtMin(vue(l).totalMinutes) : '-'}</span> },
    {
      key: 'conforme', header: 'Verdict', align: 'center',
      render: (l) => (
        <div className="flex flex-col items-center gap-0.5">
          {vue(l).conforme
            ? <span className="inline-flex items-center gap-1 rounded-full bg-green-50 px-2 py-0.5 text-xs font-semibold text-green-700"><ShieldCheck size={12} /> Conforme</span>
            : <span className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-xs font-bold text-red-700"><ShieldAlert size={12} /> Non conforme</span>}
          {/* Conforme sur le papier, exposé en audit : la nuance décide de l'action. */}
          {!inclureNonAdoptees && l.ecartVerdict && (
            <span className="text-xs font-medium text-amber-700" title="Deviendrait non conforme si les détections automatiques non prises en charge étaient comptées">
              exposé en audit
            </span>
          )}
        </div>
      ),
    },
  ];

  return (
    <div>
      <PageHeader
        title="Conformité ARCEP (DR1 / DR2)"
        subtitle={`${MOIS_OPTIONS.find((o) => o.value === data.mois)?.label ?? data.mois}${data.zone ? ` · zone ${data.zone}` : ''} · détections automatiques comptées une fois prises en charge`}
        backHref="/rapports"
        actions={<MenuExport base="/rapports/conformite-arcep/export" name="conformite-arcep" query={`mois=${mois}${zone ? `&zone_id=${zone}` : ''}`} />}
      />

      <div className="mb-4 grid grid-cols-2 gap-4 md:grid-cols-4">
        <StatCard title="Sites analysés" value={String(data.sitesAnalyses)} subtitle="stations de base actives" icon={WifiOff} color="bg-[rgb(var(--brand))]" />
        <StatCard title="Hors seuil DR1" value={String(data.nonConformesDr1)} subtitle={`> ${data.seuils.dr1Max} indisponibilités ≥ 1 h dans le mois`} icon={ShieldAlert} color={data.nonConformesDr1 ? 'bg-[#B23124]' : 'bg-[rgb(var(--accent))]'} />
        <StatCard title="Hors seuil DR2" value={String(data.nonConformesDr2)} subtitle="au moins 1 coupure continue > 3 h dans une journée" icon={ShieldAlert} color={data.nonConformesDr2 ? 'bg-[#B23124]' : 'bg-[rgb(var(--accent))]'} />
        <StatCard
          title={inclureNonAdoptees ? 'Non conformes (réel)' : 'Non conformes'}
          value={String(inclureNonAdoptees ? data.nonConformesReel : data.nonConformes)}
          subtitle={inclureNonAdoptees ? 'détections non adoptées incluses' : `${data.sitesEcartVerdict} de plus si non adoptées comptées`}
          icon={CalendarRange}
          color={(inclureNonAdoptees ? data.nonConformesReel : data.nonConformes) ? 'bg-[#B26A00]' : 'bg-[rgb(var(--accent))]'}
        />
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-3">
        <div className="w-56">
          <Select aria-label="Mois" value={mois} onChange={(e) => setMois(e.target.value)} options={MOIS_OPTIONS} />
        </div>
        {optionsZones.length > 0 && (
          <div className="w-44">
            <Select value={zone} onChange={(e) => setZone(e.target.value)} options={optionsZones} placeholder="Toutes zones" />
          </div>
        )}
        <label className="flex cursor-pointer items-center gap-2 text-sm text-gray-600">
          <input type="checkbox" checked={seulNonConformes} onChange={(e) => setSeulNonConformes(e.target.checked)} />
          Non conformes uniquement
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-sm text-gray-600"
          title="Compte aussi les détections automatiques que le NOC n'a pas prises en charge : elles ne figurent pas dans le chiffre officiel, mais l'usager a subi la coupure.">
          <input type="checkbox" checked={inclureNonAdoptees} onChange={(e) => setInclureNonAdoptees(e.target.checked)} />
          Inclure les détections non adoptées
          {data.detectionsNonAdoptees > 0 && (
            <span className="rounded-full bg-amber-50 px-1.5 py-0.5 text-xs font-semibold text-amber-700">{data.detectionsNonAdoptees}</span>
          )}
        </label>
      </div>

      {lignes.length === 0 ? (
        <EmptyState title={seulNonConformes ? 'Aucun site non conforme 🎉' : 'Aucun site'} />
      ) : (
        <DataTable columns={columns} data={lignes} />
      )}

      <p className="mt-4 max-w-3xl text-xs text-gray-500">
        DR1 : nombre de fois qu&apos;une même station est restée indisponible au moins une heure <b>au cours du mois</b> (seuil ≤ 2 par mois).
        DR2 : plus longue indisponibilité <b>continue</b> d&apos;une même station au cours d&apos;une journée (seuil ≤ 3 h) -
        <b> pas de cumul d&apos;épisodes</b> : deux coupures distinctes de 2 h dans la journée ne font pas 4 h. Le cumul du mois
        est affiché à titre indicatif. Station indisponible = site entièrement
        hors service (y compris entraîné par son site amont). Une même panne fusionnée en un seul épisode.
        Par défaut, une détection automatique n&apos;est comptée qu&apos;une fois prise en charge par le NOC (chiffre officiel) ;
        la case « inclure les détections non adoptées » montre l&apos;exposition réelle en cas d&apos;audit.
      </p>
    </div>
  );
}
