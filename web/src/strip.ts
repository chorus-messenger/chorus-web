/**
 * iOS: Der deckende Streifen oben (#status-strip, gegen den iOS-26/27-Weichzeichner) bekommt die Farben der Spalten
 * darunter: dunkel über der Seitenleiste, weiß über der Liste, Grund über dem Chat. Vorher war er einfarbig und lag
 * als graues Band über Liste und Chat, das wie der Weichzeichner aussah. Die Hintergrundfarbe des Streifens bleibt
 * deckend (danach richtet sich iOS), das Bild darüber zeichnet nur die Spalten nach.
 */
const strip = document.getElementById('status-strip');
const ios = typeof CSS !== 'undefined' && CSS.supports('-webkit-touch-callout', 'none');

const COLS = ['.sidebar', '.pane-list', '.pane-chat', '.pane-side', '.sp-nav', '.sp-main', '.tab-page'];

function colorAt(x: number, y: number): string | null {
  let el = document.elementFromPoint(x, y) as HTMLElement | null;
  while (el && el !== document.documentElement) {
    if (el.id === 'status-strip') return null;
    const c = getComputedStyle(el).backgroundColor;
    if (c && c !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(c)) return c;
    el = el.parentElement;
  }
  return null;
}

let raf = 0;
function paint() {
  raf = 0;
  if (!strip) return;
  const W = window.innerWidth;
  const edges = new Set<number>([0, W]);
  for (const sel of COLS) {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      edges.add(Math.max(0, Math.min(W, Math.round(r.left))));
      edges.add(Math.max(0, Math.min(W, Math.round(r.right))));
    }
  }
  const xs = [...edges].sort((a, b) => a - b);
  // knapp unter dem Streifen messen: dort liegen die Köpfe der Spalten
  const y = strip.offsetHeight + 4;
  const stops: string[] = [];
  let last = '';
  for (let i = 0; i < xs.length - 1; i++) {
    const a = xs[i], b = xs[i + 1];
    if (b - a < 1) continue;
    const c = colorAt((a + b) / 2, y) ?? last;
    if (!c) continue;
    stops.push(`${c} ${a}px ${b}px`);
    last = c;
  }
  const img = stops.length > 1 ? `linear-gradient(to right, ${stops.join(', ')})` : '';
  if (strip.style.getPropertyValue('--strip-img') !== img) strip.style.setProperty('--strip-img', img || 'none');
}
export function repaintStrip() { if (ios && !raf) raf = requestAnimationFrame(paint); }

if (ios && strip) {
  window.addEventListener('resize', repaintStrip);
  window.addEventListener('hashchange', repaintStrip);
  window.addEventListener('chorus:theme', repaintStrip);
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', repaintStrip);
  // Spalten ändern sich mit dem Aufbau der App (Chat auf/zu, Einstellungen, Leiste eingeklappt)
  const mo = new MutationObserver(() => { repaintStrip(); setTimeout(repaintStrip, 260); });
  const watch = () => {
    const app = document.querySelector('.app');
    mo.observe(document.getElementById('root') ?? document.body, { childList: true });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    if (app) mo.observe(app, { childList: true, attributes: true, attributeFilter: ['class'] });
    else setTimeout(watch, 300);
  };
  watch();
  setInterval(repaintStrip, 2000);
}
