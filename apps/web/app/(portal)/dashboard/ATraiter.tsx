'use client';

import Link from 'next/link';
import { AlertTriangle, Fuel, WifiOff, type LucideIcon } from 'lucide-react';
import { useTypesIncident } from '@/lib/typesIncident';
import { cn, compter, fmtDate, fmtNumber } from '@/lib/utils';
import { defilable } from '@/lib/defilable';

/** Réponse de /rapports/dashboard, pour la partie « à traiter » et « état du parc ». */
export interface DonneesDashboard {
  sitesActifs: number; sitesCritiques: number; sitesVides: number; sitesFaibles: number; sitesOk: number; sitesSansNiveau: number;
  sitesCoupes: number; incidentsOuverts: number; incidentsCritiques: number;
  stockTotalLitres: number; autonomieMediane: number | null;
  prochainesRuptures: { siteId: string; nom: string; region: string; stockLitres: number; autonomieJours: number; niveau: string }[];
  incidentsCritiquesOuverts: { id: string; siteNom: string; type: string; dateOuverture: string }[];
}

/** Qui a accès à quoi (mêmes rôles que le menu) : pas de lien vers une page refusée. */
const ACCES = {
  stock: ['SUPERVISEUR', 'MANAGER', 'ADMIN', 'DIRECTION'],
  coupures: ['SUPERVISEUR', 'MANAGER', 'ADMIN', 'DIRECTION', 'NOC'],
  incidents: ['TECHNICIEN', 'SUPERVISEUR', 'MANAGER', 'ADMIN', 'NOC'],
  sites: ['TECHNICIEN', 'SUPERVISEUR', 'MANAGER', 'ADMIN', 'NOC'],
  carte: ['SUPERVISEUR', 'MANAGER', 'ADMIN', 'NOC'],
};
const lienSi = (role: string, page: keyof typeof ACCES, href: string) => (ACCES[page].includes(role) ? href : undefined);
const s = (n: number) => (n > 1 ? 's' : '');
const PANNEAU = 'rounded-xl border border-gray-100 bg-white shadow-sm';

/** Une urgence : combien, de quoi c'est fait, et la liste déjà filtrée. */
function Carte({ icone: Icone, sujet, n, quoi, detail, href, lien }: {
  icone: LucideIcon; sujet: string; n: number; quoi: string; detail: string; href?: string; lien: string;
}) {
  const contenu = (
    <>
      <span className="flex items-center gap-2 text-sm font-semibold text-gray-700">
        <Icone size={17} className={n ? 'text-red-700' : 'text-gray-500'} aria-hidden="true" /> {sujet}
      </span>
      <span className="flex flex-wrap items-baseline gap-2">
        <b className={cn('text-4xl font-extrabold leading-tight tabular-nums', n ? 'text-red-800' : 'text-gray-800')}>{fmtNumber(n)}</b>
        <span className="text-[15px] font-semibold text-gray-800">{quoi}</span>
      </span>
      <span className="text-sm text-gray-600">{detail}</span>
      {href && <span className="mt-1 text-sm font-semibold text-[rgb(var(--brand-light))] underline">{lien}</span>}
    </>
  );
  const cls = cn(PANNEAU, 'flex flex-col gap-1.5 px-5 py-4');
  return href
    ? <Link href={href} className={cn(cls, 'transition-shadow hover:shadow-md')}>{contenu}</Link>
    : <div className={cls}>{contenu}</div>;
}

export function ATraiter({ d, role, coupesParSociete }: { d: DonneesDashboard; role: string; coupesParSociete: { nom: string; sitesCoupes: number }[] }) {
  const { labelDe } = useTypesIncident();
  const critiques = d.sitesCritiques - d.sitesVides;
  const societes = coupesParSociete.filter((p) => p.sitesCoupes > 0).sort((a, b) => b.sitesCoupes - a.sitesCoupes);
  // Un lot peut avoir deux titulaires : le site compte alors chez les deux.
  const partages = societes.reduce((t, p) => t + p.sitesCoupes, 0) - d.sitesCoupes;
  return (
    <>
      <h1 className="text-xl font-bold text-gray-800">À traiter maintenant</h1>
      <section aria-label="À traiter maintenant" className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <Carte icone={Fuel} sujet="Carburant" n={d.sitesCritiques} quoi={`site${s(d.sitesCritiques)} à ravitailler`}
          detail={d.sitesCritiques ? `${compter(d.sitesVides, 'vide')}, ${compter(critiques, 'critique')}` : 'Aucune cuve vide ni critique'}
          href={lienSi(role, 'stock', `/carburant/stock${d.sitesCritiques ? '?niveau=ALERTE' : ''}`)}
          lien={d.sitesCritiques > 1 ? `Voir les ${fmtNumber(d.sitesCritiques)} sites` : 'Voir le stock'} />
        <Carte icone={WifiOff} sujet="Réseau" n={d.sitesCoupes} quoi={`site${s(d.sitesCoupes)} coupé${s(d.sitesCoupes)}`}
          detail={!d.sitesCoupes ? 'Aucune coupure de site entier'
            : societes.length ? societes.slice(0, 3).map((p) => `${p.nom} ${p.sitesCoupes}`).join(', ') + (societes.length > 3 ? '…' : '') + (partages > 0 ? ` (${compter(partages, 'site partagé', 'sites partagés')})` : '')
              : 'Coupure du site entier'}
          href={lienSi(role, 'coupures', `/supervision/coupures${d.sitesCoupes ? '?technos=SITE&heritees=1' : ''}`)} lien="Voir les coupures" />
        <Carte icone={AlertTriangle} sujet="Incidents" n={d.incidentsCritiques} quoi={`critique${s(d.incidentsCritiques)}`}
          detail={d.incidentsOuverts ? `sur ${fmtNumber(d.incidentsOuverts)} incident${s(d.incidentsOuverts)} ouvert${s(d.incidentsOuverts)}` : 'Aucun incident ouvert'}
          href={lienSi(role, 'incidents', `/incidents?statut=ACTIFS${d.incidentsCritiques ? '&severite=CRITIQUE' : ''}`)} lien="Voir les incidents" />
      </section>

      <section aria-label="Les plus urgents" className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Tableau titre="Prochaines ruptures" aide="Sites pas encore vides, du plus urgent au moins urgent" vide="Aucune rupture prévue."
          tetes={['Site', 'Région', 'Stock estimé (L)', 'Autonomie']} droite={2}
          lignes={d.prochainesRuptures.map((r) => ({
            cle: r.siteId, href: lienSi(role, 'sites', `/sites/${r.siteId}`),
            cellules: [r.nom, r.region, fmtNumber(r.stockLitres),
              <span key="a" className={cn('whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-bold',
                r.niveau === 'CRITIQUE' ? 'bg-red-100 text-red-800' : r.niveau === 'FAIBLE' ? 'bg-amber-100 text-amber-900' : 'bg-gray-100 text-gray-700')}>
                {r.autonomieJours.toLocaleString('fr-FR')} j
              </span>],
          }))} />
        <Tableau titre="Incidents critiques ouverts" aide="Du plus récent au plus ancien" vide="Aucun incident critique ouvert."
          tetes={['Site', 'Type', 'Ouvert le']} droite={2}
          lignes={d.incidentsCritiquesOuverts.map((i) => ({
            cle: i.id, href: lienSi(role, 'incidents', `/incidents/${i.id}`),
            cellules: [i.siteNom, labelDe(i.type), fmtDate(i.dateOuverture)],
          }))} />
      </section>
    </>
  );
}

/** Petit tableau de lecture : la première colonne ouvre la fiche ; à partir de `droite`, aligné à droite. */
function Tableau({ titre, aide, vide, tetes, droite, lignes }: {
  titre: string; aide: string; vide: string; tetes: string[]; droite: number;
  lignes: { cle: string; href?: string; cellules: React.ReactNode[] }[];
}) {
  const cote = (i: number) => (i >= droite ? 'text-right tabular-nums' : 'text-left');
  return (
    <div className={cn(PANNEAU, 'overflow-hidden')}>
      <div className="px-5 pb-3 pt-4">
        <h2 className="text-[15px] font-semibold text-gray-800">{titre}</h2>
        <p className="mt-0.5 text-xs text-gray-600">{aide}</p>
      </div>
      {lignes.length === 0 ? <p className="border-t border-gray-100 px-5 py-6 text-sm text-gray-600">{vide}</p> : (
        <div ref={defilable} className="overflow-x-auto">
          <table className="w-full text-sm" aria-label={titre}>
            <thead>
              <tr className="bg-gray-50 text-xs text-gray-600">
                {tetes.map((t, i) => <th key={t} scope="col" className={cn('whitespace-nowrap px-3 py-2.5 font-semibold first:pl-5 last:pr-5', cote(i))}>{t}</th>)}
              </tr>
            </thead>
            <tbody>
              {lignes.map((l) => (
                <tr key={l.cle} className="border-t border-gray-100">
                  {l.cellules.map((c, i) => (
                    <td key={i} className={cn('px-3 py-2.5 text-gray-700 first:pl-5 last:pr-5', cote(i), i === 0 && 'font-semibold text-gray-800')}>
                      {i === 0 && l.href ? <Link href={l.href} className="hover:underline">{c}</Link> : c}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Le parc en une bande : la part de chaque niveau, et le chiffre qui ouvre sa liste. */
export function EtatDuParc({ d, role }: { d: DonneesDashboard; role: string }) {
  const critiques = d.sitesCritiques - d.sitesVides;
  const parts = [[d.sitesVides, '#E5484D'], [critiques, '#FF9C9C'], [d.sitesFaibles, '#FFB020'], [d.sitesOk, '#3BC9AF'], [d.sitesSansNiveau, '#5B7899']] as const;
  const stock = (niveau: string) => lienSi(role, 'stock', `/carburant/stock?niveau=${niveau}`);
  const chiffres: { v: string; l: string; c?: string; href?: string }[] = [
    { v: fmtNumber(d.sitesActifs), l: 'sites actifs', href: lienSi(role, 'sites', '/sites') },
    { v: fmtNumber(d.sitesVides), l: 'vides', c: '#FF9C9C', href: stock('VIDE') },
    { v: fmtNumber(critiques), l: 'critiques', c: '#FFC2C2', href: stock('CRITIQUE') },
    { v: fmtNumber(d.sitesFaibles), l: 'faibles', c: '#FFC04D', href: stock('FAIBLE') },
    { v: fmtNumber(d.sitesOk), l: 'OK', c: '#5FDCC4', href: stock('OK') },
    { v: fmtNumber(d.sitesSansNiveau), l: 'sans niveau calculé' },
    { v: d.stockTotalLitres >= 10_000 ? `${Math.round(d.stockTotalLitres / 1000)}k L` : `${fmtNumber(Math.round(d.stockTotalLitres))} L`, l: 'stock connu' },
    { v: d.autonomieMediane != null ? `${d.autonomieMediane.toLocaleString('fr-FR')} j` : '-', l: 'autonomie médiane' },
  ];
  const carte = lienSi(role, 'carte', '/supervision/carte');
  return (
    <section aria-label="État du parc" className="flex flex-col gap-3.5 rounded-xl bg-[rgb(var(--brand))] px-5 py-4 text-white shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[15px] font-semibold">État du parc</h2>
        {carte && <Link href={carte} className="inline-flex min-h-6 items-center text-sm text-[#BFE9DF] underline">Voir la carte</Link>}
      </div>
      <div aria-hidden="true" className="flex h-2 gap-0.5 overflow-hidden rounded-full">
        {parts.filter(([n]) => n > 0).map(([n, couleur]) => <span key={couleur} style={{ flex: n, background: couleur, minWidth: 3 }} />)}
      </div>
      <ul className="flex flex-wrap justify-between gap-x-5 gap-y-3">
        {chiffres.map((x) => {
          const contenu = (
            <>
              <b className="block text-xl leading-tight tabular-nums" style={{ color: x.c ?? '#FFFFFF' }}>{x.v}</b>
              <span className={cn('text-xs text-[#D3DFEB]', x.href && 'underline')}>{x.l}</span>
            </>
          );
          return <li key={x.l}>{x.href ? <Link href={x.href} className="block rounded">{contenu}</Link> : contenu}</li>;
        })}
      </ul>
    </section>
  );
}
