'use client';

import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Columns3, Download, FileText, Filter, Plus, RotateCcw, X } from 'lucide-react';
import { api } from '@/lib/api';
import { downloadFile } from '@/lib/download';
import { useDebounce } from '@/lib/hooks/useDebounce';
import { useFiltresUrl } from '@/lib/hooks/useFiltresUrl';
import { MenuFichier } from '@/components/shared/MenuFichier';
import { PageHeader } from '@/components/shared/PageHeader';
import { FilterBar } from '@/components/shared/FilterBar';
import { DataTable, Column } from '@/components/shared/DataTable';
import { TableSkeleton, ErrorState } from '@/components/shared/states';
import { cn, fmtNumber } from '@/lib/utils';
import { BOUTON, CHAMP, usePanneau } from './panneau';
import { CLES_ETAT, EtatVue, VuesEnregistrees } from './VuesEnregistrees';

type TypeColonne = 'texte' | 'nombre' | 'date' | 'booleen';
type Valeur = string | number | boolean | null;
interface ColonneParc { key: string; header: string; rubrique: string; type: TypeColonne; aide?: string }
interface Ligne { siteId: string; valeurs: Record<string, Valeur>; alertes: Record<string, 'rouge' | 'orange'> }
interface Reponse {
  colonnes: ColonneParc[]; lignes: Ligne[]; total: number;
  options: Record<'region' | 'zone' | 'prestataire' | 'energie', string[]>;
}

const COLONNES_DEFAUT = 'region,energie,stockEstime,autonomie,dateRupture,dernierDepotage,indexGE,heuresAvantVidange,derniereMaintenance,joursSansVisite,incidentsOuverts';
const FILTRES_DEFAUT = { cols: COLONNES_DEFAUT, f: '', tri: '', search: '', region: '', zone: '', prestataire: '', energie: '', vue: '' };
type Filtres = typeof FILTRES_DEFAUT;

/** Vues prêtes à l'emploi : elles fixent colonnes, filtres et tri, pas la région ni la zone choisies. */
const VUES: { nom: string; aide: string; etat: Pick<Filtres, 'cols' | 'f' | 'tri'> }[] = [
  { nom: 'Générale', aide: "L'essentiel de chaque domaine", etat: { cols: COLONNES_DEFAUT, f: '', tri: '' } },
  {
    nom: 'Carburant à risque', aide: 'Autonomie de 14 jours au plus, rupture la plus proche en premier',
    etat: { cols: 'region,zone,energie,stockEstime,stockConnu,dateMesure,consoJour,autonomie,dateRupture,dernierDepotage,volumeDepotage,priorite', f: 'autonomie~max~14', tri: 'dateRupture:asc' },
  },
  {
    nom: 'Vidanges à prévoir', aide: 'Moins de 50 heures avant la vidange, ou vidange dépassée',
    etat: { cols: 'region,zone,prestataire,marqueGE,puissanceGE,indexGE,dateIndexGE,heuresGEJour,derniereVidange,heuresAvantVidange', f: 'heuresAvantVidange~max~50', tri: 'heuresAvantVidange:asc' },
  },
  {
    nom: 'Sites non visités', aide: 'Aucune visite depuis plus de 30 jours, ou jamais',
    etat: { cols: 'region,zone,prestataire,derniereVisite,joursSansVisite,derniereMaintenance,dernierDepotage,prochaineMaintenance,tachesRestantes,inaccessibleDepuis', f: 'derniereVisite~plusde~30', tri: 'derniereVisite:asc' },
  },
];

const OPERATEURS: Record<TypeColonne, { op: string; label: string; unite?: string; sansValeur?: boolean }[]> = {
  nombre: [
    { op: 'max', label: 'au plus' }, { op: 'min', label: 'au moins' },
    { op: 'vide', label: 'non renseigné', sansValeur: true }, { op: 'rempli', label: 'renseigné', sansValeur: true },
  ],
  date: [
    { op: 'plusde', label: 'il y a plus de (ou jamais)', unite: 'jours' },
    { op: 'moinsde', label: 'il y a moins de', unite: 'jours' },
    { op: 'dans', label: "d'ici (ou dépassé)", unite: 'jours' },
    { op: 'vide', label: 'aucune date', sansValeur: true }, { op: 'rempli', label: 'date connue', sansValeur: true },
  ],
  texte: [
    { op: 'contient', label: 'contient' },
    { op: 'vide', label: 'non renseigné', sansValeur: true }, { op: 'rempli', label: 'renseigné', sansValeur: true },
  ],
  booleen: [{ op: 'oui', label: 'oui', sansValeur: true }, { op: 'non', label: 'non', sansValeur: true }],
};

const COULEUR = { rouge: 'bg-red-100 text-red-700 font-semibold', orange: 'bg-amber-100 text-amber-800 font-medium' };
/** Dernière vue de ce navigateur, retrouvée à la prochaine ouverture. */
const CLE_MEMOIRE = 'vue-parc:derniere';

const fmtJour = (v: string) => new Date(v).toLocaleDateString('fr-FR', { timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric' });

function afficher(c: ColonneParc, v: Valeur | undefined): string {
  if (v == null || v === '') return '-';
  if (c.type === 'booleen') return v ? 'Oui' : 'Non';
  if (c.type === 'date') return fmtJour(String(v));
  if (c.type === 'nombre') return fmtNumber(Number(v));
  return String(v);
}

function ChoixColonnes({ colonnes, choisies, onChange }: {
  colonnes: ColonneParc[]; choisies: string[]; onChange: (cles: string[]) => void;
}) {
  const { ouvert, setOuvert, ref } = usePanneau();
  const proposees = colonnes.filter((c) => c.key !== 'nom');
  const rubriques = [...new Set(proposees.map((c) => c.rubrique))];
  const basculer = (cles: string[], actif: boolean) => {
    const s = new Set(choisies);
    for (const k of cles) if (actif) s.add(k); else s.delete(k);
    onChange(proposees.filter((c) => s.has(c.key)).map((c) => c.key));
  };
  return (
    <div className="relative" ref={ref}>
      <button type="button" className={BOUTON} onClick={() => setOuvert(!ouvert)} aria-expanded={ouvert}>
        <Columns3 size={15} /> Colonnes ({choisies.length})
      </button>
      {ouvert && (
        <div className="absolute left-0 top-full z-40 mt-2 max-h-[65vh] w-[min(90vw,760px)] overflow-y-auto rounded-xl border border-gray-100 bg-white p-4 shadow-xl">
          <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
            {rubriques.map((r) => {
              const cs = proposees.filter((c) => c.rubrique === r);
              const toutes = cs.every((c) => choisies.includes(c.key));
              return (
                <div key={r}>
                  <div className="mb-1 flex items-center justify-between border-b border-gray-100 pb-1">
                    <p className="text-xs font-semibold text-gray-700">{r}</p>
                    <button type="button" className="text-xs font-medium text-[rgb(var(--brand-light))] hover:underline"
                      onClick={() => basculer(cs.map((c) => c.key), !toutes)}>{toutes ? 'Aucune' : 'Toutes'}</button>
                  </div>
                  {cs.map((c) => (
                    <label key={c.key} title={c.aide} className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-sm text-gray-700 hover:bg-gray-50">
                      <input type="checkbox" checked={choisies.includes(c.key)} onChange={(e) => basculer([c.key], e.target.checked)} />
                      {c.header}
                    </label>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function AjoutFiltre({ colonnes, onAjout }: { colonnes: ColonneParc[]; onAjout: (f: string) => void }) {
  const { ouvert, setOuvert, ref } = usePanneau();
  const [cle, setCle] = useState('');
  const [op, setOp] = useState('');
  const [valeur, setValeur] = useState('');
  const col = colonnes.find((c) => c.key === cle);
  const ops = col ? OPERATEURS[col.type] : [];
  const choisi = ops.find((o) => o.op === op);
  const pret = !!choisi && (choisi.sansValeur || (col!.type === 'texte' ? !!valeur.trim() : valeur !== '' && Number.isFinite(Number(valeur))));
  return (
    <div className="relative" ref={ref}>
      <button type="button" className={BOUTON} onClick={() => setOuvert(!ouvert)} aria-expanded={ouvert}>
        <Plus size={15} /> Filtre
      </button>
      {ouvert && (
        <form
          className="absolute left-0 top-full z-40 mt-2 w-72 space-y-2 rounded-xl border border-gray-100 bg-white p-3 shadow-xl"
          onSubmit={(e) => {
            e.preventDefault();
            if (!pret) return;
            // « | » et « ~ » séparent les filtres dans l'adresse de la page.
            onAjout(`${cle}~${op}~${choisi!.sansValeur ? '' : valeur.trim().replace(/[|~]/g, ' ')}`);
            setCle(''); setOp(''); setValeur(''); setOuvert(false);
          }}
        >
          <select aria-label="Colonne à filtrer" className={CHAMP} value={cle} onChange={(e) => {
            const c = colonnes.find((x) => x.key === e.target.value);
            setCle(e.target.value); setOp(c ? OPERATEURS[c.type][0].op : ''); setValeur('');
          }}>
            <option value="">Colonne…</option>
            {[...new Set(colonnes.map((c) => c.rubrique))].map((r) => (
              <optgroup key={r} label={r}>
                {colonnes.filter((c) => c.rubrique === r).map((c) => <option key={c.key} value={c.key}>{c.header}</option>)}
              </optgroup>
            ))}
          </select>
          {col && (
            <select aria-label="Condition" className={CHAMP} value={op} onChange={(e) => setOp(e.target.value)}>
              {ops.map((o) => <option key={o.op} value={o.op}>{o.label}</option>)}
            </select>
          )}
          {choisi && !choisi.sansValeur && (
            <div className="flex items-center gap-2">
              <input aria-label="Valeur" autoFocus className={CHAMP} type={col!.type === 'texte' ? 'text' : 'number'} step="any" value={valeur} onChange={(e) => setValeur(e.target.value)} />
              {choisi.unite && <span className="text-sm text-gray-500">{choisi.unite}</span>}
            </div>
          )}
          <button type="submit" disabled={!pret} className="w-full rounded-lg bg-[rgb(var(--brand))] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40">Ajouter</button>
        </form>
      )}
    </div>
  );
}

function VueParc() {
  const { data: session } = useSession();
  const role = (session?.user as { role?: string })?.role ?? '';
  const { valeurs, appliquer, reinitialiser } = useFiltresUrl(FILTRES_DEFAUT);
  const [recherche, setRecherche] = useState(valeurs.search);
  const debounced = useDebounce(recherche);
  useEffect(() => {
    if (debounced !== valeurs.search) appliquer({ search: debounced });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);

  const etat = useMemo(() => Object.fromEntries(CLES_ETAT.map((k) => [k, valeurs[k]])) as EtatVue, [valeurs]);

  // Une adresse nue rouvre la dernière vue de ce navigateur ; une adresse qui
  // porte déjà des choix (lien reçu, retour d'une fiche) prime.
  const restauree = useRef(false);
  useEffect(() => {
    try {
      if (!restauree.current) {
        restauree.current = true;
        const brut = window.location.search ? null : localStorage.getItem(CLE_MEMOIRE);
        if (brut) {
          const memo = JSON.parse(brut) as Partial<Filtres>;
          appliquer({ ...memo, cols: memo.cols || COLONNES_DEFAUT });
          return;
        }
      }
      // Région, zone… ne sont retenues qu'avec une vue enregistrée, dont elles font partie.
      const { cols, f, tri } = etat;
      localStorage.setItem(CLE_MEMOIRE, JSON.stringify(valeurs.vue ? { ...etat, vue: valeurs.vue } : { cols, f, tri }));
    } catch { /* stockage indisponible : vue par défaut */ }
  }, [etat, valeurs.vue, appliquer]);

  // Colonnes hors requête : en cocher une n'interroge pas le serveur.
  const params = useMemo(() => {
    const p: Record<string, string> = {};
    for (const k of ['f', 'tri', 'search', 'region', 'zone', 'prestataire', 'energie'] as const) if (valeurs[k]) p[k] = valeurs[k];
    return p;
  }, [valeurs]);
  const { data, isLoading, isError, isFetching } = useQuery({
    queryKey: ['vue-parc', params],
    queryFn: () => api.get('/rapports/vue-parc', { params }).then((r) => r.data.data as Reponse),
    placeholderData: keepPreviousData,
  });

  const catalogue = useMemo(() => data?.colonnes ?? [], [data?.colonnes]);
  const demandees = valeurs.cols.split(',');
  const affichees = catalogue.filter((c) => c.key === 'nom' || demandees.includes(c.key));
  const choisies = affichees.filter((c) => c.key !== 'nom').map((c) => c.key);
  // Le site d'abord, même devant le code.
  const ordonnees = [...affichees.filter((c) => c.key === 'nom'), ...affichees.filter((c) => c.key !== 'nom')];

  const colonnes: Column<Ligne>[] = ordonnees.map((c) => ({
    key: c.key,
    header: c.header,
    align: c.type === 'nombre' ? 'right' : c.type === 'booleen' ? 'center' : 'left',
    epinglee: c.key === 'nom',
    className: 'whitespace-nowrap',
    render: (l) => {
      const texte = afficher(c, l.valeurs[c.key]);
      if (c.key === 'nom') return <span className="font-medium text-gray-800">{texte}</span>;
      const niveau = l.alertes[c.key];
      if (niveau) return <span className={cn('rounded px-1.5 py-0.5', COULEUR[niveau])}>{texte === '-' ? 'Jamais' : texte}</span>;
      return texte === '-' ? <span className="text-gray-500">-</span> : texte;
    },
  }));

  const filtres = valeurs.f ? valeurs.f.split('|') : [];
  const libelleFiltre = (brut: string) => {
    const [cle, op, valeur] = brut.split('~');
    const c = catalogue.find((x) => x.key === cle);
    if (!c) return null;
    const o = OPERATEURS[c.type].find((x) => x.op === op);
    return `${c.header} : ${o?.label ?? op}${o?.sansValeur ? '' : ` ${valeur}${o?.unite ? ` ${o.unite}` : ''}`}`;
  };

  // Vue partagée ou lien reçu : le serveur écarte un filtre sur une colonne masquée, on le dit.
  const filtresIgnores = data ? filtres.filter((f) => !catalogue.some((c) => c.key === f.split('~')[0])).length : 0;

  const [cleTri, sensTri] = valeurs.tri.split(':');
  const exporter = (format: 'xlsx' | 'pdf') => {
    const q = new URLSearchParams({ ...params, colonnes: ['nom', ...choisies].join(',') });
    return downloadFile(`/rapports/vue-parc/export/${format}?${q}`, `Vue du parc.${format}`);
  };
  const selects = ([['region', 'Toutes régions'], ['zone', 'Toutes zones'], ['prestataire', 'Tous prestataires'], ['energie', 'Toutes énergies']] as const)
    .map(([key, label]) => ({
      key, label, value: valeurs[key], onChange: (v: string) => appliquer({ [key]: v }),
      options: (data?.options[key] ?? []).map((o) => ({ value: o, label: o })),
    }));

  return (
    <div>
      <PageHeader
        title="Vue du parc"
        subtitle="Une ligne par site, avec les colonnes de votre choix"
        backHref="/rapports"
        actions={
          <MenuFichier titre="Exporter cette vue" sousTitre="Colonnes, filtres et tri de l'écran" exports={[
            { icone: Download, titre: 'Excel', detail: 'Pour trier et calculer', onClick: () => exporter('xlsx') },
            {
              icone: FileText, titre: 'PDF', onClick: () => exporter('pdf'),
              detail: choisies.length > 12 ? 'Beaucoup de colonnes pour une page A4 : Excel sera plus lisible' : 'Pour imprimer ou transmettre',
            },
          ]} />
        }
      />

      {/* `relative` : sous 1280 px, les panneaux des vues s'ancrent à cette ligne pour ne pas déborder. */}
      <div className="relative mb-3 flex flex-wrap items-center gap-2">
        {VUES.map((v) => {
          const active = !valeurs.vue && v.etat.cols === valeurs.cols && v.etat.f === valeurs.f && v.etat.tri === valeurs.tri;
          return (
            <button key={v.nom} type="button" title={v.aide} aria-pressed={active} onClick={() => appliquer({ ...v.etat, vue: '' })}
              className={cn('rounded-full border px-3 py-1 text-sm font-medium', active
                ? 'border-[rgb(var(--brand))] bg-[rgb(var(--brand))] text-white'
                : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50')}>
              {v.nom}
            </button>
          );
        })}
        <VuesEnregistrees etat={etat} vueId={valeurs.vue} onOuvrir={appliquer} />
      </div>

      <FilterBar search={recherche} onSearch={setRecherche} searchPlaceholder="Rechercher un site ou une ville…" filters={selects} />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <ChoixColonnes colonnes={catalogue} choisies={choisies} onChange={(c) => appliquer({ cols: c.join(',') || 'region' })} />
        <AjoutFiltre colonnes={catalogue} onAjout={(f) => appliquer({ f: [...filtres, f].join('|') })} />
        {filtres.map((f, i) => {
          const texte = libelleFiltre(f);
          return texte && (
            <span key={`${f}-${i}`} className="inline-flex items-center gap-1.5 rounded-full bg-[rgb(var(--brand)/0.08)] px-3 py-1 text-xs font-medium text-[rgb(var(--brand))]">
              <Filter size={12} /> {texte}
              <button type="button" aria-label={`Retirer le filtre ${texte}`} onClick={() => appliquer({ f: filtres.filter((_, j) => j !== i).join('|') })}><X size={13} /></button>
            </span>
          );
        })}
        {filtresIgnores > 0 && (
          <span className="rounded-full bg-amber-50 px-3 py-1 text-xs text-amber-800">
            {filtresIgnores > 1 ? `${filtresIgnores} filtres portent` : '1 filtre porte'} sur une colonne fermée à votre profil : la liste peut être plus longue que prévu
          </span>
        )}
        <button type="button" className="inline-flex items-center gap-1 px-2 py-1 text-xs text-gray-500 hover:text-gray-700"
          onClick={() => { setRecherche(''); reinitialiser(); }}>
          <RotateCcw size={13} /> Réinitialiser
        </button>
        <span className={cn('ml-auto text-sm text-gray-500', isFetching && 'opacity-50')}>
          {data && (data.lignes.length === data.total ? `${fmtNumber(data.total)} sites` : `${fmtNumber(data.lignes.length)} sites sur ${fmtNumber(data.total)}`)}
        </span>
      </div>

      {isLoading ? <TableSkeleton rows={10} cols={8} /> : isError || !data ? <ErrorState message="La vue du parc n'a pas pu être chargée." /> : (
        <>
          <DataTable
            columns={colonnes} data={data.lignes} rowKey={(l) => l.siteId} toolbar={false} maxHeight="65vh"
            emptyMessage="Aucun site ne correspond à ces filtres"
            // La fiche du site n'est pas ouverte au profil Direction.
            rowHref={role === 'DIRECTION' ? undefined : (l) => `/sites/${l.siteId}`}
            serverSort={cleTri ? { key: cleTri, dir: sensTri === 'desc' ? -1 : 1 } : null}
            onServerSort={(s) => appliquer({ tri: s ? `${s.key}:${s.dir === -1 ? 'desc' : 'asc'}` : '' })}
          />
          <p className="mt-2 text-xs text-gray-500">
            Rouge : à traiter (rupture proche ou passée, vidange dépassée, plus de 60 jours sans visite). Orange : à surveiller.
            Stock estimé et rupture supposent une consommation régulière depuis la dernière mesure : vérifiez « Mesuré le ».
          </p>
        </>
      )}
    </div>
  );
}

export default function VueParcPage() {
  return <Suspense fallback={<TableSkeleton rows={10} cols={8} />}><VueParc /></Suspense>;
}
