'use client';

import { useEffect, useId, useSyncExternalStore } from 'react';

/**
 * Lien entre le tableau affiché et le menu « Exporter » de la même page : le
 * tableau annonce ses colonnes visibles, le menu les retrouve dans le fichier
 * (« Celles du tableau »). Un registre plutôt qu'une prop : le menu vit dans
 * l'en-tête, le choix des colonnes dans la barre du tableau.
 */
export interface ColonneVue { key: string; header: string; exportKey?: string | string[] }
export interface TableauAffiche { feuille?: string; colonnes: ColonneVue[] }
export interface FeuilleExport { feuille?: string; colonnes: { key: string; header: string }[] }

const tableaux = new Map<string, TableauAffiche>();
const menus = new Set<string>();
const VIDE: TableauAffiche[] = [];
let liste: TableauAffiche[] = VIDE;
const abonnes = new Set<() => void>();
const prevenir = () => { liste = [...tableaux.values()]; abonnes.forEach((f) => f()); };
const abonner = (f: () => void) => { abonnes.add(f); return () => { abonnes.delete(f); }; };

/** Annonce les colonnes visibles d'un tableau, tant qu'il est à l'écran (null = rien à annoncer). */
export function useAnnoncerTableau(tableau: TableauAffiche | null) {
  const id = useId();
  const signature = JSON.stringify(tableau);
  useEffect(() => {
    const t = JSON.parse(signature) as TableauAffiche | null;
    if (!t) return;
    tableaux.set(id, t); prevenir();
    return () => { tableaux.delete(id); prevenir(); };
  }, [id, signature]);
}

export function useAnnoncerMenuExport() {
  const id = useId();
  useEffect(() => {
    menus.add(id); prevenir();
    return () => { menus.delete(id); prevenir(); };
  }, [id]);
}

export const useTableauxAffiches = () => useSyncExternalStore(abonner, () => liste, () => VIDE);
export const useExportPresent = () => useSyncExternalStore(abonner, () => menus.size > 0, () => false);

const normaliser = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9%]+/g, ' ').trim();

/** Colonnes du fichier qui portent la donnée affichée : clé déclarée, même intitulé, puis même clé. */
function clesDuFichier(c: ColonneVue, f: FeuilleExport): string[] {
  const declarees = c.exportKey == null ? [] : [c.exportKey].flat();
  const presentes = declarees.filter((k) => f.colonnes.some((x) => x.key === k));
  if (presentes.length || declarees.length) return presentes;
  const titre = normaliser(c.header);
  const trouvee = f.colonnes.find((x) => normaliser(x.header) === titre) ?? f.colonnes.find((x) => x.key === c.key);
  return trouvee ? [trouvee.key] : [];
}

/**
 * Traduit les tableaux affichés en sélection de colonnes pour l'API
 * (`Feuille::cle`). Null quand le fichier ne ressemble à aucun tableau de la
 * page : on ne propose alors que « Toutes les colonnes ».
 */
export function apparierColonnes(affiches: TableauAffiche[], feuilles: FeuilleExport[]) {
  const jetons = new Set<string>();
  const absentes = new Set<string>();
  const touchees = new Set<string>();
  let nb = 0;
  for (const t of affiches) {
    const candidates = feuilles.filter((f) => !t.feuille || f.feuille === t.feuille);
    let meilleure: { f: FeuilleExport; cles: string[][]; score: number } | null = null;
    for (const f of candidates) {
      const cles = t.colonnes.map((c) => clesDuFichier(c, f));
      const score = cles.filter((k) => k.length).length;
      if (!meilleure || score > meilleure.score) meilleure = { f, cles, score };
    }
    // Moins de la moitié des colonnes retrouvées : ce n'est pas le même tableau.
    if (!meilleure || meilleure.score * 2 < t.colonnes.length) continue;
    const { f, cles, score } = meilleure;
    nb += score;
    touchees.add(f.feuille ?? '');
    cles.forEach((k, i) => (k.length
      ? k.forEach((x) => jetons.add(f.feuille ? `${f.feuille}::${x}` : x))
      : absentes.add(t.colonnes[i].header)));
  }
  if (!jetons.size) return null;
  return { colonnes: [...jetons].join(','), nb, absentes: [...absentes], autresFeuilles: feuilles.length > touchees.size };
}
