/**
 * À poser en `ref` sur un cadre qui défile (`overflow-x-auto`, `overflow-auto`).
 * Quand son contenu dépasse, et seulement alors, il devient atteignable au
 * clavier : sans cela, les colonnes de droite sont hors de portée sans souris.
 */
export function defilable(el: HTMLElement | null) {
  if (!el) return;
  const nom = el.getAttribute('aria-label') ?? 'Contenu à faire défiler';
  const ajuster = () => {
    if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) {
      el.tabIndex = 0;
      el.setAttribute('role', 'group');
      el.setAttribute('aria-label', nom);
    } else {
      el.removeAttribute('tabindex');
    }
  };
  const obs = new ResizeObserver(ajuster);
  obs.observe(el);
  for (const enfant of el.children) obs.observe(enfant);
  return () => obs.disconnect();
}
