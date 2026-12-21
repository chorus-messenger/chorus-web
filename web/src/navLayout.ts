import { useMemo, useSyncExternalStore } from 'react';
import type { Network } from './api';
import { NETWORKS } from './util';
import { T } from './i18n';

/**
 * Seitenleiste (iPad/Computer) und Tableiste (Handy) wie in Photon: eine gemeinsame, vom Nutzer sortierte Liste.
 * Bereiche (Chats, Heute, Meins, Archiv, Zurückgestellt) und unter „Chats“ die Postfächer (Alle Chats, Ungelesen,
 * je Messenger). Gespeichert in inbox:nav (wird über prefs.ts auf alle Geräte übernommen).
 * Die Tableiste zeigt die ersten vier sichtbaren Bereiche, dazu „Mehr“ (Einstellungen) = fünf Symbole.
 */

export type PageKey = 'chats' | 'today' | 'mine' | 'archive' | 'snoozed';
export const PAGES: { key: PageKey; icon: string; label: () => string }[] = [
  { key: 'chats', icon: 'chat', label: () => T('Chats') },
  { key: 'today', icon: 'home', label: () => T('Heute') },
  { key: 'mine', icon: 'star', label: () => T('Meins') },
  { key: 'archive', icon: 'archive', label: () => T('Archiv') },
  { key: 'snoozed', icon: 'alarm', label: () => T('Zurückgestellt') },
];
export const TAB_COUNT = 4;
/** Ohne „Chats“ geht es nicht: nicht ausblendbar */
export const canHide = (key: string) => key !== 'chats';

export type NavEntry =
  | { key: PageKey; kind: 'page'; icon: string; label: string; hidden: boolean }
  | { key: string; kind: 'box'; net?: Network; unread?: boolean; icon: string; label: string; hidden: boolean };

type Stored = { order?: string[]; hidden?: string[] };
const KEY = 'inbox:nav';
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
window.addEventListener('chorus:prefs', emit);
window.addEventListener('storage', (e) => { if (e.key === KEY) emit(); });
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const snapshot = () => localStorage.getItem(KEY) ?? '';
function save(s: Stored | null) {
  if (s) localStorage.setItem(KEY, JSON.stringify(s)); else localStorage.removeItem(KEY);
  emit();
}

const isBox = (k: string) => k === 'all' || k === 'unread' || k.startsWith('net:');

function defaultOrder(nets: Network[]) {
  return ['chats', 'all', 'unread', ...nets.map((n) => `net:${n}`), 'today', 'mine', 'archive', 'snoozed'];
}

/** Gespeicherte Reihenfolge; Unbekanntes fällt weg, Neues (ein neuer Messenger) kommt an seinen üblichen Platz */
export function mergeOrder(stored: string[] | undefined, defaults: string[]) {
  const known = new Set(defaults);
  const out = (stored ?? []).filter((k, i, a) => known.has(k) && a.indexOf(k) === i);
  defaults.forEach((k, i) => {
    if (out.includes(k)) return;
    const next = defaults.slice(i + 1).find((n) => out.includes(n));
    if (next) out.splice(out.indexOf(next), 0, k); else out.push(k);
  });
  return out;
}

export function useNavLayout(nets: Network[]) {
  const raw = useSyncExternalStore(subscribe, snapshot);
  const netKey = nets.join(',');
  return useMemo(() => {
    let stored: Stored = {};
    try { stored = raw ? JSON.parse(raw) : {}; } catch { /* kaputt: Standard */ }
    const hiddenSet = new Set(stored.hidden ?? []);
    const order = mergeOrder(stored.order, defaultOrder(nets));
    const entries: NavEntry[] = order.flatMap((key): NavEntry[] => {
      const hidden = hiddenSet.has(key) && canHide(key);
      if (key === 'all') return [{ key, kind: 'box', icon: 'inbox', label: T('Alle Chats'), hidden }];
      if (key === 'unread') return [{ key, kind: 'box', unread: true, icon: 'dot', label: T('Ungelesen'), hidden }];
      if (key.startsWith('net:')) {
        const n = key.slice(4) as Network;
        return NETWORKS[n] ? [{ key, kind: 'box', net: n, icon: '', label: NETWORKS[n].name, hidden }] : [];
      }
      const p = PAGES.find((x) => x.key === key);
      return p ? [{ key: p.key, kind: 'page', icon: p.icon, label: p.label(), hidden }] : [];
    });
    const keys = entries.map((e) => e.key);
    const hiddenKeys = entries.filter((e) => e.hidden).map((e) => e.key);
    /** Einträge wandern nur unter ihresgleichen: Bereiche unter Bereichen, Postfächer unter „Chats“ */
    const siblings = (key: string, withHidden = false) =>
      entries.filter((e) => isBox(e.key) === isBox(key) && (withHidden || !e.hidden || e.key === key)).map((e) => e.key);
    const place = (key: string, sib: string[]) => {
      const next = [...keys];
      const slots = next.map((k, i) => (isBox(k) === isBox(key) ? i : -1)).filter((i) => i >= 0);
      const all = [...sib, ...siblings(key, true).filter((k) => !sib.includes(k))];
      slots.forEach((slot, i) => (next[slot] = all[i]));
      save({ order: next, hidden: hiddenKeys });
    };
    const visible = entries.filter((e) => !e.hidden);
    const pages = visible.filter((e): e is Extract<NavEntry, { kind: 'page' }> => e.kind === 'page');
    return {
      entries,
      pages,
      boxes: visible.filter((e): e is Extract<NavEntry, { kind: 'box' }> => e.kind === 'box'),
      /** Tableiste am Handy: die ersten vier sichtbaren Bereiche (+ „Mehr“) */
      tabs: pages.slice(0, TAB_COUNT),
      /** Was nicht in die Tableiste passt: steht am Handy unter „Mehr“ */
      more: pages.slice(TAB_COUNT),
      customised: !!stored.order || !!stored.hidden?.length,
      siblings: siblings as (key: string, withHidden?: boolean) => string[],
      move(key: string, dir: -1 | 1) {
        const sib = siblings(key);
        const i = sib.indexOf(key), j = i + dir;
        if (i < 0 || j < 0 || j >= sib.length) return;
        [sib[i], sib[j]] = [sib[j], sib[i]];
        place(key, sib);
      },
      moveBefore(key: string, before: string | null) {
        const sib = siblings(key).filter((k) => k !== key);
        const at = before ? sib.indexOf(before) : -1;
        sib.splice(at < 0 ? sib.length : at, 0, key);
        place(key, sib);
      },
      setHidden(key: string, hide: boolean) {
        if (!canHide(key)) return;
        save({ order: keys, hidden: hide ? [...new Set([...hiddenKeys, key])] : hiddenKeys.filter((k) => k !== key) });
      },
      reset() { save(null); },
    };
  }, [raw, netKey]); // eslint-disable-line react-hooks/exhaustive-deps
}

export type NavLayout = ReturnType<typeof useNavLayout>;
