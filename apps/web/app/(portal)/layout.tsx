'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { LayoutDashboard, MapPin, Wrench, Fuel, Zap, AlertTriangle, BarChart3, Settings, Menu, X, LogOut, Activity, Truck, Boxes, ShieldAlert, LineChart, Gauge, Building2, WifiOff, Network, ArrowLeftRight, Package } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { NotificationBell } from '@/components/shared/NotificationBell';
import { LogoIcon, LogoWordmark } from '@/components/shared/Logo';
import { Modale } from '@/components/shared/Modale';
import { BoutonIcone, ButtonLink } from '@/components/shared/Button';

// ── Menu latéral, par domaines ──────────────────────────────────────────────
// `groupe` regroupe visuellement ; un groupe sans entrée visible pour le rôle
// n'affiche pas son titre. `roles` = accès à la section ; `menu` (optionnel)
// restreint l'AFFICHAGE dans la barre sans retirer l'accès.
const GROUPES: Array<{ key: string; titre: string | null }> = [
  { key: 'accueil',     titre: null },
  { key: 'terrain',     titre: 'Terrain' },
  { key: 'carburant',   titre: 'Carburant' },
  { key: 'supervision', titre: 'Supervision' },
  { key: 'pilotage',    titre: 'Pilotage' },
];

const NAV_ITEMS = [
  { groupe: 'accueil', href: '/dashboard', label: 'Tableau de bord', icon: LayoutDashboard, roles: ['TECHNICIEN','SUPERVISEUR','MANAGER','ADMIN','DIRECTION','NOC','TRANSPORTEUR'] },

  // ── Terrain : le quotidien des équipes d'exploitation ──
  { groupe: 'terrain', href: '/sites',       label: 'Sites',         icon: MapPin,        roles: ['TECHNICIEN','SUPERVISEUR','MANAGER','ADMIN','NOC'] },
  { groupe: 'terrain', href: '/maintenance', label: 'Maintenance',   icon: Wrench,        roles: ['TECHNICIEN','SUPERVISEUR','MANAGER','ADMIN'] },
  // Liste des pièces de rechange posées : lecture seule, bornée côté API au
  // périmètre de l'utilisateur (un superviseur prestataire ne voit que ses sites).
  { groupe: 'terrain', href: '/pieces-changees', label: 'Pièces changées', icon: Package,    roles: ['SUPERVISEUR','MANAGER','ADMIN','DIRECTION'] },
  { groupe: 'terrain', href: '/incidents',   label: 'Incidents',     icon: AlertTriangle, roles: ['TECHNICIEN','SUPERVISEUR','MANAGER','ADMIN','NOC'] },
  { groupe: 'terrain', href: '/actifs',      label: "Parc d'actifs", icon: Boxes,         roles: ['SUPERVISEUR','MANAGER','ADMIN'] },
  { groupe: 'terrain', href: '/energie',     label: 'Énergie',       icon: Zap,           roles: ['SUPERVISEUR','MANAGER','ADMIN'] },
  // Bilan CEET sur période : pendant du bilan carburant (index = jauge).
  { groupe: 'terrain', href: '/energie/bilan', label: 'Bilan énergie', icon: Zap,           roles: ['SUPERVISEUR','MANAGER','ADMIN','DIRECTION'] },

  // ── Carburant : stock, appro et flotte ──
  // DIRECTION ajoutée : elle lisait le stock par la carte du hub Rapports, qui
  // n'a pas à héberger un écran d'exploitation - mais retirer la carte sans
  // ouvrir le menu l'aurait privée d'un accès qu'elle avait (l'API le lui
  // accorde déjà : rbac de /rapports/stock-carburant).
  { groupe: 'carburant', href: '/carburant/stock',      label: 'Stock carburant',  icon: Fuel,           roles: ['SUPERVISEUR','MANAGER','ADMIN','DIRECTION'] },
  // Bilan sur période libre : stock aux bornes + conso par conservation.
  { groupe: 'carburant', href: '/carburant/bilan',      label: 'Bilan conso & stock', icon: BarChart3,   roles: ['SUPERVISEUR','MANAGER','ADMIN','DIRECTION'] },
  { groupe: 'carburant', href: '/carburant/commandes',  label: 'Appro. carburant', icon: Truck,          roles: ['TRANSPORTEUR','MANAGER','ADMIN'] },
  // Fiches de chargement : le transporteur n'ouvre que LES SIENNES (l'API
  // filtre et revérifie son prestataire) - sans cette entrée, la section
  // hors-menu /carburant lui refusait la fiche d'un BL.
  { groupe: 'carburant', href: '/carburant/livraisons', label: 'Mes chargements',  icon: Truck,          roles: ['TRANSPORTEUR','SUPERVISEUR','MANAGER','ADMIN'], menu: ['TRANSPORTEUR'] },
  // Transferts, purges et avoirs : écritures hors chaîne BC → BL → dépotage.
  { groupe: 'carburant', href: '/carburant/mouvements', label: 'Mouvements gasoil', icon: ArrowLeftRight, roles: ['SUPERVISEUR','MANAGER','ADMIN','DIRECTION'] },
  // Détection de vol : donnée sensible INTERNE (l'API la refuse aux comptes
  // prestataires) - l'entrée disparaît pour eux via internesSeulement.
  { groupe: 'carburant', href: '/carburant/pertes',     label: 'Pertes carburant', icon: ShieldAlert,    roles: ['SUPERVISEUR','MANAGER','ADMIN','DIRECTION'], internesSeulement: true },
  // Référentiels camions/chauffeurs : le transporteur y gère SON parc (l'API le
  // filtre), le pilotage y renseigne capacités de citerne et jaugeages.
  { groupe: 'carburant', href: '/carburant/flotte',     label: 'Flotte transport', icon: Truck,          roles: ['TRANSPORTEUR','MANAGER','ADMIN'], menu: ['TRANSPORTEUR','MANAGER','ADMIN'] },

  // ── Supervision réseau : temps réel et topologie ──
  // TRANSPORTEUR inclus sur la carte : l'API lui sert une vue dédiée (ses sites
  // à livrer, sans aucune donnée d'exploitation dans l'info-bulle).
  { groupe: 'supervision', href: '/supervision/carte',     label: 'Carte',           icon: MapPin,   roles: ['SUPERVISEUR','MANAGER','ADMIN','NOC','TRANSPORTEUR'] },
  { groupe: 'supervision', href: '/supervision/incidents', label: 'Incidents live',  icon: Activity, roles: ['SUPERVISEUR','MANAGER','ADMIN','NOC'] },
  { groupe: 'supervision', href: '/supervision/coupures',  label: 'Coupures réseau', icon: WifiOff,  roles: ['SUPERVISEUR','MANAGER','ADMIN','DIRECTION','NOC'] },
  { groupe: 'supervision', href: '/supervision/topologie', label: 'Topologie',       icon: Network,  roles: ['SUPERVISEUR','MANAGER','ADMIN','DIRECTION','NOC'] },
  // Contrôles de vraisemblance : réservé aux équipes internes (le serveur
  // refuse déjà la route à un compte prestataire).
  { groupe: 'supervision', href: '/supervision/anomalies', label: 'Anomalies de saisie', icon: AlertTriangle, roles: ['SUPERVISEUR','MANAGER','ADMIN','DIRECTION'] },
  // Entrée directe pour le NOC (les autres rôles y accèdent via la page Rapports :
  // `menu` restreint l'affichage dans la barre, `roles` reste la liste d'accès).
  { groupe: 'supervision', href: '/rapports/disponibilite-reseau', label: 'Dispo réseau', icon: BarChart3, roles: ['NOC','SUPERVISEUR','MANAGER','ADMIN','DIRECTION'], menu: ['NOC'] },

  // ── Pilotage : direction, analyses et administration ──
  { groupe: 'pilotage', href: '/direction',      label: 'Direction',      icon: LineChart, roles: ['MANAGER','ADMIN','DIRECTION'] },
  { groupe: 'pilotage', href: '/fiabilite-ge',   label: 'Fiabilité GE',   icon: Gauge,     roles: ['MANAGER','ADMIN','DIRECTION'] },
  { groupe: 'pilotage', href: '/rapports',       label: 'Rapports',       icon: BarChart3, roles: ['SUPERVISEUR','MANAGER','ADMIN','DIRECTION'] },
  { groupe: 'pilotage', href: '/administration', label: 'Administration', icon: Settings,  roles: ['ADMIN'] },
];

type GroupeMenu = { key: string; titre: string | null; items: Array<{ href: string; label: string; icon: React.ElementType }> };

/** Entrées et pied du menu : communs à la barre latérale et au tiroir du téléphone. */
function ContenuMenu({ groupesVisibles, pathname, nom, userRole, deplie, onNaviguer }: {
  groupesVisibles: GroupeMenu[];
  pathname: string;
  nom?: string | null;
  userRole: string;
  deplie: boolean;
  /** Referme le tiroir, même si l'on touche la page déjà affichée. */
  onNaviguer?: () => void;
}) {
  return (
    <>
      {/* Nav items */}
      <nav aria-label="Menu principal" className="min-h-0 flex-1 overflow-y-auto py-3 px-2">
        {groupesVisibles.map((g, gi) => (
          <div key={g.key} className={gi > 0 ? 'mt-3' : undefined}>
            {g.titre && (deplie ? (
              <p className="px-3 pb-1 text-xs font-semibold uppercase tracking-wider text-[#A9C0DB]">{g.titre}</p>
            ) : (
              <div className="mx-2 mb-2 border-t border-[rgb(var(--brand-light)/0.6)]" />
            ))}
            <div className="space-y-1">
              {g.items.map((item) => {
                const Icon = item.icon;
                const active = pathname.startsWith(item.href);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'flex items-center gap-3 px-3 py-2 max-md:min-h-11 rounded-lg text-sm transition-colors',
                      active
                        // Liseré en couleur d'IDENTITÉ : le seul endroit de
                        // l'interface, avec le logo, où la marque s'affiche
                        // en tant que telle. Rare, donc lisible.
                        ? 'bg-[rgb(var(--brand-light))] text-white font-medium border-l-[3px] border-[rgb(var(--brand-accent))]'
                        : 'text-blue-100 hover:bg-[rgb(var(--brand-light)/0.6)] border-l-[3px] border-transparent'
                    )}
                    onClick={onNaviguer}
                    title={!deplie ? item.label : undefined}
                    aria-label={!deplie ? item.label : undefined}
                  >
                    <Icon size={18} className="flex-shrink-0" />
                    {deplie && <span>{item.label}</span>}
                  </Link>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* User info */}
      <div className="border-t border-[rgb(var(--brand-light))] p-3">
        <div className={cn('flex items-center gap-3', !deplie && 'justify-center')}>
          <div className="w-8 h-8 rounded-full bg-[rgb(var(--accent))] flex items-center justify-center text-xs font-bold flex-shrink-0">
            {nom?.charAt(0)?.toUpperCase() || 'U'}
          </div>
          {deplie && (
            <div className="flex-1 min-w-0">
              <p className="text-xs font-medium truncate">{nom}</p>
              <p className="text-xs text-blue-200 truncate">{userRole}</p>
            </div>
          )}
          {deplie && (
            <button
              onClick={async () => {
                // Route maison : le signOut() d'Auth.js (bêta) laissait vivre
                // les cookies de session découpés en morceaux (cf.
                // app/api/deconnexion/route.ts). Navigation complète ensuite.
                try { await fetch('/api/auth/deconnexion', { method: 'POST' }); } catch { /* on navigue quand même */ }
                window.location.assign('/login?deconnexion=1');
              }}
              className="flex h-8 w-8 items-center justify-center rounded hover:text-red-300 transition-colors max-md:h-11 max-md:w-11" title="Déconnexion" aria-label="Se déconnecter">
              <LogOut size={16} />
            </button>
          )}
        </div>
        {/* Version déployée : la question du support (« quelle version vois-tu ? »). */}
        {deplie && (
          <p className="mt-2 text-center text-xs text-blue-200">E&M OpS v{process.env.NEXT_PUBLIC_APP_VERSION}</p>
        )}
      </div>
    </>
  );
}

export default function PortalLayout({ children }: { children: React.ReactNode }) {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [tiroir, setTiroir] = useState(false);
  const pathname = usePathname();
  // Téléphone : le menu est un tiroir. Il se ferme à la navigation, et si
  // l'écran s'élargit (rotation) la barre latérale reprend sa place.
  useEffect(() => { setTiroir(false); }, [pathname]);
  useEffect(() => {
    const large = window.matchMedia('(min-width: 768px)');
    const fermer = () => { if (large.matches) setTiroir(false); };
    large.addEventListener('change', fermer);
    return () => large.removeEventListener('change', fermer);
  }, []);
  // Tablette : la barre ouverte écrasait le contenu, elle est repliée par défaut
  // sous 1024 px et après chaque navigation. Sous 768 px, elle est masquée.
  useEffect(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 1024) setSidebarOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);
  const router = useRouter();
  const { data: session } = useSession();
  const userRole = (session?.user as { role?: string })?.role || '';

  // « Ma société » : un superviseur rattaché à un prestataire doit compléter la
  // fiche de sa société (coordonnées des fiches de validation PDF) avant de
  // naviguer - première connexion bloquée sur /ma-societe tant que c'est vide.
  const { data: maSociete } = useQuery({
    queryKey: ['ma-societe'],
    queryFn: () => api.get('/ma-societe').then((r) => r.data.data as { nom: string; ficheComplete: boolean } | null),
    enabled: userRole === 'SUPERVISEUR',
    staleTime: 60_000,
  });
  useEffect(() => {
    if (userRole === 'SUPERVISEUR' && maSociete && !maSociete.ficheComplete && pathname !== '/ma-societe') {
      router.replace('/ma-societe');
    }
  }, [userRole, maSociete, pathname, router]);

  const visibleItems = [
    ...NAV_ITEMS.filter(item => ((item as { menu?: string[] }).menu ?? item.roles).includes(userRole)
      && !((item as { internesSeulement?: boolean }).internesSeulement && maSociete)),
    ...(userRole === 'SUPERVISEUR' && maSociete ? [{ groupe: 'pilotage', href: '/ma-societe', label: 'Ma société', icon: Building2, roles: ['SUPERVISEUR'] }] : []),
  ];
  // Groupes affichés : ceux où le rôle a au moins une entrée. Le titre n'apparaît
  // que barre ouverte ; repliée, un simple filet sépare les groupes.
  const groupesVisibles = GROUPES
    .map((g) => ({ ...g, items: visibleItems.filter((i) => (i as { groupe?: string }).groupe === g.key) }))
    .filter((g) => g.items.length > 0);

  const menu = { groupesVisibles, pathname, nom: session?.user?.name, userRole };

  // Garde de rôle. La déduction par préfixe de menu laissait SANS AUCUNE GARDE
  // les pages qu'aucune entrée ne préfixe (/carburant/depotages, /carburant/
  // livraisons, /supervision/alertes…) : elles étaient ouvertes à tout rôle
  // connecté. Cette table couvre explicitement ces sections orphelines, et le
  // menu sert de repli pour le reste.
  const SECTIONS_HORS_MENU: Array<{ prefixe: string; roles: string[] }> = [
    { prefixe: '/carburant', roles: ['TECHNICIEN', 'SUPERVISEUR', 'MANAGER', 'ADMIN'] },
    { prefixe: '/supervision', roles: ['SUPERVISEUR', 'MANAGER', 'ADMIN', 'DIRECTION', 'NOC'] },
    { prefixe: '/energie', roles: ['TECHNICIEN', 'SUPERVISEUR', 'MANAGER', 'ADMIN'] },
    { prefixe: '/rapports', roles: ['SUPERVISEUR', 'MANAGER', 'ADMIN', 'DIRECTION', 'NOC'] },
    { prefixe: '/administration', roles: ['ADMIN'] },
  ];
  // Règles PROFONDES : une page enfouie sous une section dont elle ne partage
  // pas les rôles. Elles priment sur le menu et sur les sections hors-menu, qui
  // ne raisonnent que par préfixe - le rapprochement héritait sinon des rôles de
  // « Appro. carburant » (dont TRANSPORTEUR) et affichait une page en erreur au
  // lieu d'un « accès refusé » propre. L'API refuse déjà (rbac + INTERNE_ONLY).
  const REGLES_PROFONDES: Array<{ test: RegExp; roles: string[] }> = [
    { test: /^\/carburant\/commandes\/[^/]+\/rapprochement/, roles: ['SUPERVISEUR', 'MANAGER', 'ADMIN', 'DIRECTION'] },
    // Saisie d'un relevé pris hors application : l'API la refuse hors ADMIN, la page
    // héritait sinon des rôles de /energie (dont TECHNICIEN) et affichait un formulaire inutilisable.
    { test: /^\/energie\/releves\/nouveau/, roles: ['ADMIN'] },
  ];
  const correspond = (href: string) => pathname === href || pathname.startsWith(href + '/');
  const section = [...NAV_ITEMS].sort((a, b) => b.href.length - a.href.length).find((item) => correspond(item.href));
  const horsMenu = SECTIONS_HORS_MENU.find((s) => correspond(s.prefixe));
  const profonde = REGLES_PROFONDES.find((r) => r.test.test(pathname));
  const rolesAutorises = profonde?.roles ?? section?.roles ?? horsMenu?.roles;
  const accesRefuse = userRole && rolesAutorises && !rolesAutorises.includes(userRole) && pathname !== '/ma-societe';

  return (
    <div className="flex h-screen supports-[height:100dvh]:h-dvh bg-gray-50 overflow-hidden">
      {/* Premier arrêt du clavier : passer les vingt entrées du menu. */}
      <a href="#contenu" className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-[60] focus:rounded-lg focus:bg-white focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-[rgb(var(--brand))] focus:shadow-lg">
        Aller au contenu
      </a>
      {/* ── Sidebar ─────────────────────────────────────────── */}
      <aside className={cn(
        'fond-sombre hidden md:flex flex-col bg-[rgb(var(--brand))] text-white transition-all duration-300 z-20',
        sidebarOpen ? 'w-64' : 'w-16'
      )}>
        {/* Logo */}
        <div className="flex items-center justify-between h-16 px-4 border-b border-[rgb(var(--brand-light))]">
          {sidebarOpen && (
            <span className="flex items-center gap-2 font-bold text-lg tracking-tight">
              <LogoIcon size={26} variant="dark" />
              <LogoWordmark variant="dark" />
            </span>
          )}
          <button type="button" onClick={() => setSidebarOpen(!sidebarOpen)}
            aria-expanded={sidebarOpen} aria-label={sidebarOpen ? 'Réduire le menu' : 'Déplier le menu'} className="p-1 rounded hover:bg-[rgb(var(--brand-light))] transition-colors">
            {sidebarOpen ? <X size={20} /> : <Menu size={20} />}
          </button>
        </div>

        <ContenuMenu {...menu} deplie={sidebarOpen} />
      </aside>

      {/* ── Menu du téléphone ───────────────────────────────── */}
      {tiroir && (
        <Modale onClose={() => setTiroir(false)} etiquette="Menu"
          fond="items-stretch justify-start p-0 md:hidden"
          className="fond-sombre flex h-full w-[min(18rem,85vw)] flex-col rounded-none bg-[rgb(var(--brand))] p-0 text-white">
          <div className="flex h-16 shrink-0 items-center justify-between border-b border-[rgb(var(--brand-light))] pl-4 pr-2">
            <span className="flex items-center gap-2 text-lg font-bold tracking-tight">
              <LogoIcon size={26} variant="dark" />
              <LogoWordmark variant="dark" />
            </span>
            <BoutonIcone label="Fermer le menu" icon={X} onClick={() => setTiroir(false)}
              className="text-white hover:bg-[rgb(var(--brand-light))] hover:text-white max-md:h-11 max-md:w-11" />
          </div>
          <ContenuMenu {...menu} deplie onNaviguer={() => setTiroir(false)} />
        </Modale>
      )}

      {/* ── Main content ────────────────────────────────────── */}
      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        {/* Header */}
        <header className="h-16 bg-white border-b border-gray-200 flex items-center justify-between gap-2 px-2 md:px-6 flex-shrink-0">
          <div className="flex min-w-0 items-center gap-1">
            <BoutonIcone label="Ouvrir le menu" icon={Menu} aria-haspopup="dialog" aria-expanded={tiroir} onClick={() => setTiroir(true)}
              className="text-gray-700 max-md:h-11 max-md:w-11 md:hidden [&>svg]:h-5 [&>svg]:w-5" />
            {/* Fil de section (PAS un h1 : le titre de page est l'unique h1,
                deux h1 identiques cassaient l'accessibilité et les tests). */}
            <p className="truncate text-gray-800 font-semibold text-sm">
              {visibleItems.find(i => pathname.startsWith(i.href))?.label || 'Portail'}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-3 max-md:pr-2">
            <NotificationBell />
            <div className="hidden text-xs text-gray-500 sm:block">
              {new Date().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })}
            </div>
          </div>
        </header>

        {/* Page content */}
        <main id="contenu" tabIndex={-1} className="flex-1 overflow-auto p-4 md:p-6">
          {accesRefuse ? (
            <div className="flex h-full flex-col items-center justify-center text-center">
              <div className="rounded-full bg-red-50 p-4"><ShieldAlert size={32} className="text-red-600" /></div>
              <h2 className="mt-4 text-lg font-semibold text-gray-800">Accès refusé</h2>
              <p className="mt-1 max-w-sm text-sm text-gray-500">Cette section n&apos;est pas ouverte à votre profil. Contactez votre responsable si vous pensez y avoir droit.</p>
              <ButtonLink href="/dashboard" className="mt-4">Retour au tableau de bord</ButtonLink>
            </div>
          ) : children}
        </main>
      </div>
    </div>
  );
}
