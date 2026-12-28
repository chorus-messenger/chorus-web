import { Component, StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './nav'; // vor App: Verlauf ordnen, bevor die App die Adresse liest
import App from './App';
import './styles.css';
import { applyAccent, applyBubbles, applyChatBg, applyShape } from './bubbles';
import { T } from './i18n';
import { applyFont } from './prefs';
import { preloadSnapshot } from './snapshot';
import './strip';
applyAccent();
applyFont();
applyBubbles();
applyChatBg();
applyShape();

// iOS-Statusleiste: Farbe beim Wechsel Hell/Dunkel nachziehen. Das Meta-Tag wird ersetzt statt geändert,
// weil iOS eine bloße Änderung in der Web-App oft übersieht. Farbe = Hintergrund der Kopfleiste (--bg).
const syncThemeColor = () => {
  // Auf iOS die Farbe des deckenden Streifens oben (Pastell: body hat nur einen Verlauf, keine Farbe)
  const strip = document.getElementById('status-strip');
  const sc = strip && getComputedStyle(strip).display !== 'none' ? getComputedStyle(strip).backgroundColor : '';
  const c = sc || getComputedStyle(document.body).backgroundColor;
  const old = document.querySelector('meta[name="theme-color"]');
  if (!c || old?.getAttribute('content') === c) return;
  const m = document.createElement('meta');
  m.name = 'theme-color';
  m.content = c;
  if (old) old.replaceWith(m); else document.head.appendChild(m);
};
const darkMq = window.matchMedia?.('(prefers-color-scheme: dark)');
// Kein Neuladen bei Moduswechsel: iOS meldet im Hintergrund falsche Wechsel, das Neuladen wirkte wie ein Neustart der App.
// Die Leistenfarbe der Homescreen-App passt iOS dann erst beim nächsten Start an.
darkMq?.addEventListener?.('change', () => requestAnimationFrame(syncThemeColor));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') requestAnimationFrame(syncThemeColor);
});
requestAnimationFrame(syncThemeColor);

// iOS verkleinert beim Einblenden der Tastatur nicht die Seite, sondern schiebt sie hoch.
// Wir passen die App deshalb an den sichtbaren Bereich an, damit nichts verrutscht und keine Lücke entsteht.
// Überarbeitet 2026-12-21 (iPad: Chat rutschte hoch/runter oder blieb oben stehen):
//  - Gilt für jedes Gerät mit Touch (html.touch), nicht nur für schmale Fenster. Vorher war das iPad quer
//    (breiter als 860 px) gar nicht an den sichtbaren Bereich gebunden und wurde von Safari verschoben.
//  - Die gemerkte Tastaturhöhe gilt je Ausrichtung und lernt auch „keine Tastatur“ (Hardware-Tastatur,
//    schwebende Tastatur am iPad). Vorher schrumpfte die App beim Fokus um eine alte Tastaturhöhe und
//    sprang dann zurück.
//  - Ändert sich das Fenster ohne Tastatur (Drehen, Split View, Stage Manager), gilt die neue Höhe sofort als volle Höhe.
//  - Nach dem Schließen der Tastatur steht die App immer wieder oben bündig (Fenster zurückgescrollt).
const vv = window.visualViewport;
const touchDevice = navigator.maxTouchPoints > 0 || window.matchMedia('(pointer: coarse)').matches;
if (touchDevice) document.documentElement.classList.add('touch');
if (vv && touchDevice) {
  const root = document.documentElement;
  let maxH = vv.height;
  // Ausrichtung vom Bildschirm, nicht vom Fenster: am iPad hochkant schrumpft das Fenster mit offener Tastatur so weit,
  // dass es breiter als hoch ist. Das galt vorher als „Drehen“, setzte die volle Höhe auf die kleine Höhe zurück
  // und die App hielt die Tastatur danach für geschlossen (Eingabe verdeckt).
  const orient = () => {
    const t = screen.orientation?.type;
    if (t) return t.startsWith('landscape') ? 'l' : 'p';
    return Math.abs(Number(window.orientation) || 0) === 90 ? 'l' : 'p';
  };
  const kbKey = () => `inbox:kbh:${orient()}`;
  // Tastaturhöhe merken: Beim nächsten Fokus gleitet die App sofort mit der Tastatur nach oben,
  // statt erst nach dem Einblenden (iOS meldet die neue Höhe erst, wenn die Tastatur schon steht).
  let kbH = Number(localStorage.getItem(kbKey())) || 0;
  /** größte Tastaturhöhe der laufenden Eingabe (0 = es kam keine Bildschirmtastatur) */
  let sessionMax = -1;
  // In der iOS-Web-App schrumpft innerHeight mit, daran lässt sich die Tastatur nicht erkennen.
  // Deshalb zusätzlich: Ein Textfeld hat den Fokus = Tastatur möglich.
  const typing = () => !!document.activeElement?.matches('input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=button]):not([type=submit]), textarea, select, [contenteditable]');
  let settleT: number[] = [];
  const set = (h: number, kbd: boolean) => {
    root.style.setProperty('--vvh', `${Math.round(h)}px`);
    root.classList.toggle('kbd', kbd);
    if (!kbd && !typing()) root.style.setProperty('--vvt', '0px'); // ohne Tastatur ist die App immer oben bündig
  };
  const pinTop = () => { if (window.scrollY || document.documentElement.scrollTop) window.scrollTo(0, 0); };
  const learn = () => {
    if (sessionMax < 0) return;
    kbH = sessionMax > 120 ? Math.round(sessionMax) : 0;
    localStorage.setItem(kbKey(), String(kbH));
    sessionMax = -1;
  };
  // Vorhergesagte Höhen (Tastatur zu, Rückkehr aus dem Hintergrund) später mit der echten Größe abgleichen.
  const settle = () => {
    settleT.forEach(clearTimeout);
    settleT = [450, 1100].map((ms) => window.setTimeout(() => {
      if (document.visibilityState === 'hidden' || vv.height < 150) return;
      if (!typing()) {
        // Deutlich kleiner = iOS meldet noch die alte Tastaturhöhe; dann die Vorhersage stehen lassen.
        if (maxH - vv.height > 120) return;
        maxH = vv.height;
        pinTop();
      }
      fit();
    }, ms));
  };
  const fit = () => {
    // Im Hintergrund meldet iOS teils unsinnige Größen (bis 0). Die nicht übernehmen, sonst bleibt die App beim Öffnen leer.
    if (document.visibilityState === 'hidden' || vv.height < 150) return;
    if (!typing()) {
      // Ohne Textfeld im Fokus gibt es keine Tastatur: die sichtbare Höhe IST die volle Höhe (auch nach Drehen,
      // Split View, Stage Manager). Nur eine deutlich kleinere Meldung gilt als veraltete Tastaturhöhe.
      if (maxH - vv.height > 120) { set(maxH, false); pinTop(); return; }
      maxH = vv.height;
      set(vv.height, false);
      pinTop();
      return;
    }
    maxH = Math.max(maxH, vv.height);
    const diff = maxH - vv.height;
    sessionMax = Math.max(sessionMax, diff);
    root.style.setProperty('--vvt', `${Math.max(0, vv.offsetTop)}px`);
    set(vv.height, diff > 120);
  };
  document.addEventListener('focusin', (e) => {
    if (!typing()) return;
    if (sessionMax < 0) sessionMax = 0;
    // Safari schiebt beim Fokus die ganze Seite hoch, wenn das Feld unten unter der späteren Tastatur liegt,
    // und beim Wegklappen wieder zurück. Das war das Flackern (erst weiße Fläche, dann wandert der Chat).
    // Ist das Feld im Moment des Fokus durchsichtig, verzichtet Safari darauf; die App schrumpft ja ohnehin selbst.
    // Safari entscheidet erst, wenn die Tastatur anläuft (nicht sofort beim Fokus); nur einen Tick unsichtbar
    // reichte deshalb nur manchmal. Darum kurz unsichtbar lassen und sanft wieder einblenden. (PR #152, bestätigt)
    const el = e.target as HTMLElement | null;
    if (el?.style) {
      el.style.transition = 'none';
      el.style.opacity = '0';
      setTimeout(() => {
        el.style.transition = 'opacity .15s ease-out';
        el.style.opacity = '';
        setTimeout(() => { el.style.transition = ''; }, 200);
      }, 150);
    }
    // vorausgleiten, wenn auf diesem Gerät in dieser Ausrichtung zuletzt eine Bildschirmtastatur kam
    if (kbH > 120 && maxH - vv.height < 120) { set(maxH - kbH, true); settle(); }
    else fit();
  });
  document.addEventListener('focusout', () => setTimeout(() => {
    if (typing()) { fit(); return; } // Fokus nur gewechselt (z. B. ins nächste Feld)
    learn();
    if (maxH - vv.height > 120) { set(maxH, false); pinTop(); settle(); } // schon mit zurückgleiten
    else fit();
  }, 30));
  // Zurück aus dem Hintergrund (z. B. über eine Benachrichtigung): iOS meldet die Fenstergröße erst verspätet
  // und lässt oft noch die alte Tastaturhöhe stehen. Deshalb beim Wegwechseln die Tastatur schließen und beim
  // Zurückkommen sofort die volle Höhe setzen, ohne Animation, damit nichts nachträglich an seinen Platz rutscht.
  const snap = () => {
    root.classList.remove('vv-ready');
    set(maxH || vv.height, false);
    pinTop();
    settle();
    requestAnimationFrame(() => requestAnimationFrame(() => root.classList.add('vv-ready')));
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { (document.activeElement as HTMLElement | null)?.blur?.(); snap(); }
    else if (!typing()) snap();
  });
  window.addEventListener('pageshow', () => { if (!typing()) snap(); });
  // Drehen: neue Ausrichtung, eigene gemerkte Tastaturhöhe, volle Höhe neu messen
  const reorient = () => { maxH = 0; kbH = Number(localStorage.getItem(kbKey())) || 0; setTimeout(fit, 300); };
  window.addEventListener('orientationchange', reorient);
  let lastO = orient();
  window.addEventListener('resize', () => { if (orient() !== lastO) { lastO = orient(); reorient(); } else fit(); });
  // Verschwindet das fokussierte Feld aus der Seite (Aufnahme, Chatwechsel), meldet Safari kein focusout.
  // Solange die App „Tastatur offen“ annimmt, deshalb kurz nachsehen, ob noch ein Textfeld den Fokus hat.
  window.setInterval(() => { if (root.classList.contains('kbd') && !typing()) { learn(); fit(); } }, 700);
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  // Safari scrollt beim Fokus manchmal das Fenster selbst (trotz overflow hidden): ohne Tastatur sofort zurück
  // (nur ohne Textfeld im Fokus: sonst zeigt Safari damit gerade das Eingabefeld über der Tastatur)
  window.addEventListener('scroll', () => { if (!root.classList.contains('kbd') && !typing()) pinTop(); }, { passive: true });
  fit();
  requestAnimationFrame(() => root.classList.add('vv-ready'));
  // Labor „Tastatur-Diagnose“: Messwerte oben links einblenden (für Fehlersuche am echten Gerät)
  let diag: HTMLDivElement | null = null;
  window.setInterval(() => {
    let on = false;
    try { on = !!JSON.parse(localStorage.getItem('inbox:labs') ?? '{}')?.kbdebug; } catch { /* aus */ }
    if (!on) { diag?.remove(); diag = null; return; }
    if (!diag) { diag = document.createElement('div'); diag.className = 'kb-diag'; document.body.appendChild(diag); }
    const cs = getComputedStyle(root);
    diag.textContent = [
      `o=${orient()} so=${screen.orientation?.type ?? '-'} win=${innerWidth}×${innerHeight}`,
      `vv=${Math.round(vv.width)}×${Math.round(vv.height)} top=${Math.round(vv.offsetTop)} sy=${Math.round(scrollY)}`,
      `maxH=${Math.round(maxH)} kbH=${kbH} diff=${Math.round(maxH - vv.height)} sess=${Math.round(sessionMax)}`,
      `kbd=${root.classList.contains('kbd')} typing=${typing()} --vvh=${cs.getPropertyValue('--vvh')} --vvt=${cs.getPropertyValue('--vvt')}`,
    ].join('\n');
  }, 250);
}

/** Stürzt die Oberfläche ab, nicht leer stehen bleiben: einmal automatisch neu laden, danach einen Knopf zeigen */
class Guard extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(e: unknown) {
    console.error(e);
    const last = Number(sessionStorage.getItem('inbox:crash') || 0);
    if (Date.now() - last > 60_000) { sessionStorage.setItem('inbox:crash', String(Date.now())); location.reload(); }
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div style={{ display: 'grid', placeItems: 'center', height: '100dvh', padding: 24, textAlign: 'center', gap: 12 }}>
        <div><p>{T('Da ist etwas schiefgelaufen.')}</p><button className="btn primary" onClick={() => location.reload()}>{T('Neu laden')}</button></div>
      </div>
    );
  }
}

// Gespeicherten Stand (IndexedDB) vor dem ersten Zeichnen holen, damit die Chatliste sofort dasteht
// Scrollbalken nur beim Scrollen zeigen (Stil in styles.css, [data-scrolling])
{
  const timers = new WeakMap<Element, number>();
  document.addEventListener('scroll', (e) => {
    const el = e.target === document ? document.documentElement : e.target;
    if (!(el instanceof Element)) return;
    if (!el.hasAttribute('data-scrolling')) el.setAttribute('data-scrolling', '');
    clearTimeout(timers.get(el));
    timers.set(el, window.setTimeout(() => el.removeAttribute('data-scrolling'), 900));
  }, { capture: true, passive: true });
}

void preloadSnapshot().finally(() => createRoot(document.getElementById('root')!).render(<StrictMode><Guard><App /></Guard></StrictMode>));
