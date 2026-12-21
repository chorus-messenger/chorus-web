import { SaveAsHost } from './components/NextcloudBrowser';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { syncPush } from './push';
import { setPlanned, usePlanned } from './plannedState';
import { lazyNamed } from './lazy';
const Gallery = lazyNamed(() => import('./components/Gallery'), 'Gallery');
const MineSheet = lazyNamed(() => import('./components/MineSheet'), 'MineSheet');
const Settings = lazyNamed(() => import('./components/Settings'), 'Settings');
const AccountWizard = lazyNamed(() => import('./components/AccountWizard'), 'AccountWizard');
const NewChat = lazyNamed(() => import('./components/NewChat'), 'NewChat');
const SidePanel = lazyNamed(() => import('./components/SidePanel'), 'SidePanel');
const Today = lazyNamed(() => import('./components/Today'), 'Today');
import { api, connectEvents, type Account, type Chat, type HubEvent, type MediaKind, type Message, type Network, type ServerState } from './api';
import { keyStore, lastProfile } from './keys';
import { Lock } from './components/Lock';
import { ChatList } from './components/ChatList';
import { ChatView } from './components/ChatView';
import { Lightbox } from './components/Lightbox';
import { FileViewer } from './components/FileViewer';
import { PlayerBar } from './components/PlayerBar';
import { usePlayer } from './player';
import { Avatar } from './components/Rail';
import { TabBar, type Tab } from './components/TabBar';
import { Sidebar } from './components/Sidebar';
import { useNavLayout, type PageKey } from './navLayout';
import { Icon } from './components/Icon';
import { previewOf } from './components/Message';
import { T } from './i18n';
import { clearSnapshot, readSnapshot, snapshotLastTs, writeSnapshot, type Snapshot } from './snapshot';
import { setTyping } from './effects';
import { setBroadcast } from './broadcastState';
import { notice, undoable, useUndoHidden } from './undo';
import { UndoToast } from './components/UndoToast';
import { syncPrefs } from './prefs';
import { flushQueue, restoreQueue } from './offline';
import { useMedia } from './useMedia';

/**
 * Frisch geladene Liste mit der alten abgleichen: Unveränderte Einträge behalten ihr altes Objekt.
 * So zeichnet die Oberfläche nach dem Neuladen (z. B. App aus dem Hintergrund geholt) nur, was sich wirklich geändert hat.
 */
function keepSame<T extends { id: string }>(cur: T[] | undefined, next: T[]): T[] {
  if (!cur) return next;
  const old = new Map(cur.map((x) => [x.id, x]));
  let same = cur.length === next.length;
  const out = next.map((x, i) => {
    const o = old.get(x.id);
    const keep = o && JSON.stringify(o) === JSON.stringify(x) ? o : x;
    if (cur[i] !== keep) same = false;
    return keep;
  });
  return same ? cur : out;
}
const keepChats = (cur: Map<string, Chat>, cs: Chat[]) => new Map(keepSame([...cur.values()], cs).map((c) => [c.id, c]));

export type Filter = { nets: Network[]; unread: boolean; archived: boolean; snoozed?: boolean };
export type Panel = null | 'add' | 'new';

/** Einstellungen stehen in der Adresse: #settings oder #settings/<seite>, bei offenem Chat #chat=…&settings/… */
const SETTINGS_RE = /(?:^#|&)settings(?:\/([^&]*))?/;
/** undefined = Einstellungen zu, null = Übersicht, sonst die Seite */
function readSettings(): string | null | undefined {
  const m = location.hash.match(SETTINGS_RE);
  return m ? (m[1] ? decodeURIComponent(m[1]) : null) : undefined;
}
function settingsHash(page?: string | null) {
  const chat = location.hash.match(/chat=[^&]+/)?.[0];
  return '#' + (chat ? chat + '&' : '') + 'settings' + (page ? '/' + encodeURIComponent(page) : '');
}


export default function App() {
  // Letzter Stand vom Gerät: sofort anzeigen, der Server-Abgleich läuft dahinter
  const [snap] = useState<Snapshot | null>(() => readSnapshot(lastProfile.get()));
  const [server, setServer] = useState<ServerState | null>(() => snap ? { ...snap.server, authed: true } : null);
  const [live, setLive] = useState(false); // true, sobald der Server die Anmeldung bestätigt hat
  const [gen, setGen] = useState(0); // erhöht, wenn erst entsperrt werden musste: Hauptansicht frisch aufbauen
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [savedKey, setSavedKey] = useState<{ profileId: string; key: string } | null>(null);

  const booting = useRef<Promise<void> | null>(null);
  const boot = useCallback(() => booting.current ??= (async () => {
    setReady(false);
    try {
      let s = await api.state();
      setSavedKey(null);
      const wasLocked = !s.authed;
      if (s.profiles.length && !s.authed) {
        // Auf diesem Gerät gespeicherten Schlüssel des zuletzt benutzten Profils versuchen
        const pid = lastProfile.get() ?? (s.profiles.length === 1 ? s.profiles[0].id : null);
        const prof = s.profiles.find((p) => p.id === pid && p.initialized);
        const k = prof ? await keyStore.get(prof.id) : undefined;
        if (prof && k) {
          try { await api.unlock(prof.id, k, undefined, true); s = await api.state(); }
          catch (e: any) {
            if (e.status === 401 && e.data?.need2fa) setSavedKey({ profileId: prof.id, key: k }); // Passwort stimmt, nur der Code fehlt
            else if (e.status === 401) await keyStore.clear(prof.id);
          }
        }
      }
      if (!s.authed) clearSnapshot();
      else if (wasLocked) setGen((g) => g + 1);
      setServer(s);
      setLive(s.authed);
      setError('');
    } catch (e: any) {
      setError(T('Server nicht erreichbar. Versuche es gleich nochmal.'));
      setTimeout(boot, 3000);
    }
    setReady(true);
  })().finally(() => { booting.current = null; }), []);

  useEffect(() => { boot(); }, [boot]);
  useEffect(() => {
    const h = () => boot();
    window.addEventListener('inbox:unauthorized', h);
    return () => window.removeEventListener('inbox:unauthorized', h);
  }, [boot]);
  useEffect(() => { if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {}); }, []);
  // Push-Abo bei jedem Start und beim Zurückkommen prüfen (verschwindet z. B. nach Neuinstallation still)
  useEffect(() => {
    if (!server?.authed || !live) return;
    syncPush();
    const onVis = () => { if (document.visibilityState === 'visible') syncPush(); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [server?.authed, live]);

  if (!ready && !server) return <div className="splash"><img src="/icon.svg?v=4" width={64} alt="" /></div>;
  if (error && !server) return <div className="splash"><p>{error}</p></div>;
  if (!server!.authed) return <Lock state={server!} savedKey={savedKey} onDone={boot} />;
  return <Main key={gen} server={server!} live={live} snap={snap} onLocked={boot} onRefresh={() => api.state().then(setServer).catch(() => {})} />;
}

function Main({ server, live, snap, onLocked, onRefresh }: { server: ServerState; live: boolean; snap: Snapshot | null; onLocked: () => void; onRefresh: () => void }) {
  const [accounts, setAccounts] = useState<Account[]>(() => snap?.accounts ?? []);
  const [chats, setChats] = useState<Map<string, Chat>>(() => new Map((snap?.chats ?? []).map((c) => [c.id, c])));
  const [messages, setMessages] = useState<Map<string, Message[]>>(() => new Map(snap?.messages ?? []));
  // Aus dem Gerätespeicher übernommene Nachrichtenlisten: beim ersten Abruf durch die frischen ersetzen
  const fromSnap = useRef(new Set((snap?.messages ?? []).map(([id]) => id)));
  const [active, setActive] = useState<string | null>(() => decodeURIComponent(location.hash.match(/chat=([^&]+)/)?.[1] ?? '') || null);
  const [filter, setFilterRaw] = useState<Filter>(() => {
    try { const f = JSON.parse(localStorage.getItem('inbox:filter') ?? ''); if (Array.isArray(f.nets)) return { nets: f.nets, unread: !!f.unread, archived: false }; } catch { /* ignore */ }
    return { nets: [], unread: false, archived: false };
  });
  const setFilter = useCallback((f: Filter) => { setFilterRaw(f); localStorage.setItem('inbox:filter', JSON.stringify({ nets: f.nets, unread: f.unread })); }, []);
  const [panel, setPanel] = useState<Panel>(null);
  const [settingsPage, setSettingsPage] = useState<string | null | undefined>(readSettings);
  const wide = useMedia('(min-width: 740px)');
  // Handy: Tableiste unten (Chats, Heute, Meins; Einstellungen ist die Einstellungsseite)
  const [tab, setTab] = useState<Tab>('chats');
  // Jeder Schritt in den Einstellungen merkt seine Tiefe im Verlaufseintrag (history.state.sd): so schließt „Chats“
  // in einem Rutsch, auch wenn zwischendurch mit der Zurück-Taste oder per Wischen zurückgegangen wurde.
  const depth = () => (readSettings() === undefined ? 0 : Number(history.state?.sd) || 0);
  const settingsPush = useCallback((page: string | null) => {
    history.pushState({ sd: depth() + 1 }, '', settingsHash(page));
    setSettingsPage(page);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const openSettings = useCallback((page?: string | null) => settingsPush(page ?? null), [settingsPush]);
  const closeSettings = useCallback((then?: () => void) => {
    if (readSettings() === undefined) { then?.(); return; }
    const d = depth();
    if (d > 0) {
      if (then) window.addEventListener('popstate', () => setTimeout(then, 0), { once: true });
      history.go(-d);
    } else {
      // Direkt mit #settings gestartet: kein Zurück innerhalb von Chorus, Adresse ersetzen
      history.replaceState(null, '', location.pathname + location.search + location.hash.replace(SETTINGS_RE, '').replace(/^#$/, ''));
      setSettingsPage(undefined); then?.();
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const settingsGo = useCallback((p: string, replace?: boolean) => {
    if (replace && readSettings() !== undefined) { history.replaceState(history.state, '', settingsHash(p)); setSettingsPage(p); return; }
    settingsPush(p);
  }, [settingsPush]);
  const settingsBack = useCallback(() => {
    if (depth() > 1) history.back();
    else { history.replaceState(history.state, '', settingsHash(null)); setSettingsPage(null); }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [, setPrefsGen] = useState(0);
  useEffect(() => { const h = () => setPrefsGen((n) => n + 1); window.addEventListener('chorus:prefs', h); return () => window.removeEventListener('chorus:prefs', h); }, []);
  const [online, setOnline] = useState(true);
  // Kurze Unterbrechungen (App im Hintergrund, Netzwechsel) nicht melden, nur wenn es länger nicht klappt
  const offTimer = useRef<number | null>(null);
  const onlineStatus = useCallback((on: boolean) => {
    if (on) { if (offTimer.current) clearTimeout(offTimer.current); offTimer.current = null; setOnline(true); }
    else if (!offTimer.current) offTimer.current = window.setTimeout(() => { offTimer.current = null; setOnline(false); }, 10_000);
  }, []);
  const activeRef = useRef(active);
  activeRef.current = active;

  // Erstes Laden (erst, wenn der Server die Anmeldung bestätigt hat)
  useEffect(() => {
    if (!live) return;
    void syncPrefs(); // Aussehen & Co. vom Profil übernehmen (gleich auf allen Geräten)
    void restoreQueue(); // offline Geschriebenes wieder anzeigen und senden
    api.planned().then(setPlanned).catch(() => {});
    api.accounts().then((a) => { setAccounts(a); if (!a.some((x) => x.network !== 'notes')) setPanel('add'); });
    api.chats().then(async (cs) => {
      setChats(new Map(cs.map((c) => [c.id, c])));
      setChatsLoaded(true);
      // Die obersten Chats schon vorladen, damit sie beim Antippen sofort da sind.
      // Was der gespeicherte Stand schon bis zur neuesten Nachricht kennt, nicht neu holen (beim Öffnen wird ohnehin abgeglichen).
      const known = snapshotLastTs(snap);
      const top = [...cs].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastTs - a.lastTs).slice(0, 25);
      for (const c of top) {
        if ((known.get(c.id) ?? -1) >= c.lastTs) { loaded.current.add(c.id); fromSnap.current.delete(c.id); continue; }
        await prefetch(c.id);
      }
    });
  }, [live]); // eslint-disable-line react-hooks/exhaustive-deps

  const loaded = useRef(new Set<string>());
  const prefetch = useCallback(async (id: string) => {
    if (loaded.current.has(id)) return;
    loaded.current.add(id);
    try {
      const ms = await api.messages(id);
      setMessages((m) => {
        if (m.has(id) && !fromSnap.current.has(id)) return m;
        fromSnap.current.delete(id);
        const cur = m.get(id), next = keepSame(cur, ms);
        return next === cur ? m : new Map(m).set(id, next);
      });
    }
    catch { loaded.current.delete(id); }
  }, []);

  // Live-Ereignisse
  useEffect(() => live ? connectEvents((e: HubEvent) => {
    if (e.type === 'account') setAccounts((as) => as.some((a) => a.id === e.account.id) ? as.map((a) => a.id === e.account.id ? e.account : a) : [...as, e.account]);
    else if (e.type === 'account_removed') {
      setAccounts((as) => as.filter((a) => a.id !== e.id));
      setChats((cs) => new Map([...cs].filter(([, c]) => c.accountId !== e.id)));
    } else if (e.type === 'chat_removed') {
      setChats((cs) => { const n = new Map(cs); n.delete(e.id); return n; });
      setActive((a) => (a === e.id ? null : a));
    } else if (e.type === 'chat') {
      // Offener Chat bleibt gelesen: ein verspätetes „unread: 1“ vom Server nicht wieder anzeigen
      const open = linkedRef.current.includes(e.chat.id) && document.visibilityState === 'visible';
      setChats((cs) => new Map(cs).set(e.chat.id, open && e.chat.unread ? { ...e.chat, unread: 0 } : e.chat));
      // Gelesen (hier, auf einem anderen Gerät oder im Messenger selbst): Mitteilungen dieses Chats wegräumen
      if (!e.chat.unread && chatsRef.current.get(e.chat.id)?.unread) closeNotifications(e.chat.id);
    }
    else if (e.type === 'message') {
      // Offener Chat, dessen Verlauf noch gar nicht geladen ist (z. B. Senden über den zweiten Messenger eines zusammengeführten
      // Kontakts): Nachricht nicht verwerfen, sondern den Verlauf holen, sonst erscheint sie erst nach einem Chatwechsel
      if (linkedRef.current.includes(e.message.chatId) && !messagesRef.current.has(e.message.chatId)) window.dispatchEvent(new CustomEvent('chorus:resync', { detail: e.message.chatId }));
      setMessages((ms) => {
        const list = ms.get(e.message.chatId);
        if (!list) return ms;
        let next = e.replacedId ? list.filter((m) => m.id !== e.replacedId) : list;
        const i = next.findIndex((m) => m.id === e.message.id);
        if (i >= 0) next = next.map((m, j) => (j === i ? e.message : m));
        else { next = [...next, e.message]; next.sort((a, b) => a.ts - b.ts); }
        return new Map(ms).set(e.message.chatId, next);
      });
      // Haken in der Chatliste: Status der letzten Nachricht mitführen (gesendet → zugestellt → gelesen)
      const lm = e.message;
      setChats((cs) => {
        const c = cs.get(lm.chatId);
        if (!c || lm.ts < c.lastTs) return cs;
        const mine = lm.fromMe && !lm.deleted && lm.status !== 'received' ? lm.status : null;
        return (c.lastMine ?? null) === mine ? cs : new Map(cs).set(c.id, { ...c, lastMine: mine });
      });
      if (linkedRef.current.includes(e.message.chatId) && !e.message.fromMe && document.visibilityState === 'visible') markReadNow(e.message.chatId);
      if (!e.message.fromMe && Date.now() - e.message.ts < 60_000) setTyping(e.message.chatId, false);
    } else if (e.type === 'typing') setTyping(e.chatId, e.on);
    else if (e.type === 'message_removed') {
      setMessages((ms) => { const list = ms.get(e.chatId); return list ? new Map(ms).set(e.chatId, list.filter((m) => m.id !== e.id)) : ms; });
    } else if (e.type === 'planned') setPlanned(e.items);
    else if (e.type === 'broadcast') setBroadcast(e.job);
    else if (e.type === 'prefs') { if (e.ts !== Number(localStorage.getItem('inbox:prefsTs'))) void syncPrefs(); }
    else if (e.type === 'reminder') {
      const c = e.chat;
      if (c) {
        setBanner((b) => ({ chat: c, text: `⏰ ${e.item.note ? e.item.note + ': ' : ''}${e.item.text || T('Erinnerung')}`, n: (b?.n ?? 0) + 1, msgId: e.item.messageId ?? undefined }));
        if (bannerTimer.current) clearTimeout(bannerTimer.current);
        reminderUntil.current = Date.now() + 12000;
        bannerTimer.current = setTimeout(() => setBanner(null), 12000);
      }
    } else if (e.type === 'notify') {
      // App offen: kein System-Hinweis, nur ein dezentes Banner für andere Chats
      if (document.visibilityState === 'visible') { if (e.chat.id !== activeRef.current) showBanner(e.chat, e.message); }
      else notify(e.chat, e.message);
    }
  }, onlineStatus, onLocked, () => refreshRef.current()) : undefined, [onLocked, live]);

  const [banner, setBanner] = useState<{ chat: Chat; text: string; n: number; msgId?: string } | null>(null);
  const bannerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Computer/iPad mit Maus: Hinweis mit Schnellantwort; solange die Maus drauf ist oder getippt wird, bleibt er stehen
  const [solo] = useState(() => new URLSearchParams(location.search).has('solo')); // Chat in eigenem Fenster
  const [hoverDev] = useState(() => typeof matchMedia !== 'undefined' && matchMedia('(hover: hover) and (pointer: fine)').matches);
  const [bannerHold, setBannerHold] = useState(false);
  const holdRef = useRef(false);
  holdRef.current = bannerHold;
  const [quick, setQuick] = useState('');
  const holdBanner = () => { setBannerHold(true); if (bannerTimer.current) clearTimeout(bannerTimer.current); };
  const releaseBanner = () => {
    setBannerHold(false);
    if (bannerTimer.current) clearTimeout(bannerTimer.current);
    bannerTimer.current = setTimeout(() => { setBanner(null); setQuick(''); }, 2500);
  };
  const reminderUntil = useRef(0);
  const bannered = useRef(new Set<string>());
  function showBanner(c: Chat, m: Message) {
    if (Date.now() < reminderUntil.current) return; // Erinnerung nicht von normalen Hinweisen verdrängen lassen
    if (solo || holdRef.current) return; // eigenes Chatfenster: keine Hinweise; Schnellantwort läuft: nicht wegnehmen
    if (bannered.current.has(m.id)) return; // schon gezeigt (Live-Kanal und Push melden dieselbe Nachricht)
    bannered.current.add(m.id);
    if (bannered.current.size > 200) bannered.current = new Set([...bannered.current].slice(-100));
    const text = c.kind === 'direct' ? previewOf(m) : `${m.senderName}: ${previewOf(m)}`;
    setBanner((b) => ({ chat: c, text, n: (b?.n ?? 0) + 1 }));
    if (bannerTimer.current) clearTimeout(bannerTimer.current);
    bannerTimer.current = setTimeout(() => setBanner(null), 4000);
  }

  // Hash-Navigation (Zurück-Taste am Handy schließt den Chat)
  useEffect(() => {
    const h = () => { setActive(decodeURIComponent(location.hash.match(/chat=([^&]+)/)?.[1] ?? '') || null); setSettingsPage(readSettings()); };
    window.addEventListener('hashchange', h);
    window.addEventListener('popstate', h);
    const sw = (ev: MessageEvent) => {
      const d = ev.data;
      if (d?.openChat) openChat(d.openChat);
      // Push kam, obwohl die App offen ist (Live-Kanal war kurz weg; iOS zeigt dann trotzdem eine Mitteilung):
      // Mitteilung wegräumen und stattdessen den Hinweis in der App zeigen
      if (d?.type === 'pushed' && document.visibilityState === 'visible') {
        closeNotifications(d.tag);
        applyBadge(unreadRef.current); // der Service Worker hat eben die Zahl des Servers gesetzt; die App weiß es genauer
        const c = d.chatId ? chatsRef.current.get(d.chatId) : undefined;
        if (c && d.msgId && d.chatId !== activeRef.current) {
          const m = messagesRef.current.get(d.chatId)?.find((x) => x.id === d.msgId);
          if (m) showBanner(c, m);
          else api.messages(d.chatId).then((ms) => { const mm = ms.find((x) => x.id === d.msgId); if (mm) showBanner(chatsRef.current.get(d.chatId) ?? c, mm); }).catch(() => {});
        }
      }
    };
    navigator.serviceWorker?.addEventListener('message', sw);
    // Beim Aufwachen nachfragen, ob eine Benachrichtigung angetippt wurde (falls die Nachricht unterwegs verloren ging)
    const ask = () => { if (document.visibilityState === 'visible') navigator.serviceWorker?.controller?.postMessage({ type: 'pending-open' }); };
    document.addEventListener('visibilitychange', ask);
    window.addEventListener('focus', ask);
    ask();
    return () => {
      window.removeEventListener('hashchange', h); window.removeEventListener('popstate', h); navigator.serviceWorker?.removeEventListener('message', sw);
      document.removeEventListener('visibilitychange', ask); window.removeEventListener('focus', ask);
    };
  }, []);

  useEffect(() => {
    const open = (e: Event) => { const p = (e as CustomEvent).detail ?? null; if (readSettings() === undefined) openSettings(p); else if (p) settingsGo(p); };
    window.addEventListener('inbox:open-settings', open);
    return () => window.removeEventListener('inbox:open-settings', open);
  }, []);

  /** Ungelesen sofort lokal auf 0 setzen (nicht erst auf die Server-Antwort warten) und dem Server melden */
  const zeroUnread = useCallback((ids: string[]) => setChats((cs) => {
    let n = cs;
    for (const id of ids) { const c = cs.get(id); if (c?.unread) { if (n === cs) n = new Map(cs); n.set(id, { ...c, unread: 0 }); } }
    return n;
  }), []);
  const markReadNow = useCallback((id: string) => { zeroUnread([id]); api.markRead(id).catch(() => {}); }, [zeroUnread]);

  const chatsRef = useRef(chats);
  chatsRef.current = chats;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const unreadRef = useRef(0);
  /** Ungelesene des zuletzt angetippten Chats, bevor der Zähler auf 0 ging: Der Chat springt damit zur ersten neuen Nachricht */
  const openUnread = useRef<{ id: string; n: number; at: number } | null>(null);
  const openChat = useCallback((id: string | null) => {
    if (id) { const n = chatsRef.current.get(id)?.unread ?? 0; openUnread.current = n ? { id, n, at: Date.now() } : null; }
    const go = () => {
      if (id) { if (location.hash !== '#chat=' + encodeURIComponent(id)) location.hash = 'chat=' + encodeURIComponent(id); }
      else if (location.hash) history.back();
      setActive(id);
    };
    // iOS macht beim Navigieren (Hash-Wechsel) ein Standbild der Liste und zeigt es beim Zurückwischen.
    // Hat der Chat Ungelesene, die Zahl erst entfernen und zeichnen lassen, dann navigieren – sonst steht
    // auf dem Standbild noch die rote Zahl.
    if (id && chatsRef.current.get(id)?.unread) {
      flushSync(() => zeroUnread([id]));
      requestAnimationFrame(() => requestAnimationFrame(go));
      return;
    }
    zeroUnread(id ? [id] : linkedRef.current);
    go();
  }, []);

  // Zusammengeführter Kontakt: alle Chats derselben Person gemeinsam anzeigen
  const linkedIds = useMemo(() => {
    const c = active ? chats.get(active) : null;
    if (!c?.link) return active ? [active] : [];
    return [c.id, ...[...chats.values()].filter((x) => x.link === c.link && x.id !== c.id).map((x) => x.id)];
  }, [active, chats]);
  const linkedRef = useRef<string[]>([]);
  linkedRef.current = linkedIds;
  useEffect(() => {
    if (!live) return;
    for (const id of linkedIds.slice(1)) { void prefetch(id); markReadNow(id); }
  }, [linkedIds.join(','), live]); // eslint-disable-line react-hooks/exhaustive-deps

  // Stand auf dem Gerät merken, damit die App nach einem Kaltstart sofort etwas zeigt.
  // Nur mit gespeichertem Schlüssel („angemeldet bleiben“), sonst würde der Stand vor der Passwortabfrage sichtbar.
  const recent = useRef<string[]>((snap?.messages ?? []).map(([id]) => id));
  useEffect(() => { if (active) recent.current = [active, ...recent.current.filter((x) => x !== active)].slice(0, 8); }, [active]);
  const snapRef = useRef(() => {});
  snapRef.current = () => {
    const pid = server.profile?.id;
    if (!live || !pid || !chats.size) return;
    void keyStore.get(pid).then((k) => {
      if (k) writeSnapshot(pid, server, accounts, [...chats.values()], messages, recent.current);
      else clearSnapshot();
    });
  };
  // Höchstens alle 3 s schreiben (auch wenn laufend Neues kommt), beim Wegwechseln sofort
  const snapTimer = useRef<number | null>(null);
  useEffect(() => {
    if (!live || snapTimer.current) return;
    snapTimer.current = window.setTimeout(() => { snapTimer.current = null; snapRef.current(); }, 3000);
  }, [live, chats, messages, accounts]);
  useEffect(() => {
    const h = () => { if (document.visibilityState === 'hidden') snapRef.current(); };
    document.addEventListener('visibilitychange', h);
    return () => { document.removeEventListener('visibilitychange', h); if (snapTimer.current) clearTimeout(snapTimer.current); };
  }, []);

  // Zu einer bestimmten Nachricht springen (Suche, Galerie, Erinnerung): Chat öffnen und bis dorthin nachladen
  const [focus, setFocus] = useState<{ id: string; remoteId: string; n: number } | null>(null);
  const [gallery, setGallery] = useState<{ ids?: string[]; title: string; tab?: MediaKind } | null>(null);
  const [mine, setMine] = useState(false);
  const [chatsLoaded, setChatsLoaded] = useState(() => !!snap?.chats.length);
  const openAt = useCallback(async (m: Pick<Message, 'id' | 'chatId' | 'ts' | 'remoteId'>) => {
    const rep = chats.get(m.chatId);
    const target = rep?.link ? [...chats.values()].filter((x) => x.link === rep.link).sort((a, b) => b.lastTs - a.lastTs)[0]?.id ?? m.chatId : m.chatId;
    setGallery(null);
    openChat(target);
    let list = await api.messages(m.chatId).catch(() => [] as Message[]);
    for (let i = 0; i < 20 && list.length && list[0].ts > m.ts; i++) {
      const older = await api.messages(m.chatId, list[0].ts).catch(() => [] as Message[]);
      if (!older.length) break;
      list = [...older, ...list];
    }
    loaded.current.add(m.chatId);
    setMessages((mm) => new Map(mm).set(m.chatId, list));
    setFocus({ id: m.id, remoteId: m.remoteId, n: Date.now() });
  }, [chats]); // eslint-disable-line react-hooks/exhaustive-deps

  // Nachrichten des aktiven Chats laden
  useEffect(() => {
    if (!active || !live) return;
    let cancelled = false;
    loaded.current.add(active);
    api.messages(active).then((ms) => {
      if (cancelled) return;
      fromSnap.current.delete(active);
      setMessages((m) => {
        const cur = m.get(active), next = keepSame(cur, ms);
        return next === cur ? m : new Map(m).set(active, next); // unverändert: nicht neu zeichnen
      });
      if (ms.length < 20) api.history(active).catch(() => {});
    }).catch(() => { loaded.current.delete(active); }); // offline: beim nächsten Öffnen erneut laden statt still leer zu bleiben
    markReadNow(active);
    return () => { cancelled = true; };
  }, [active, live]);

  const loadOlderOne = useCallback(async (id: string) => {
    const list = messages.get(id) ?? [];
    // Ältere Nachrichten vorn anfügen, ohne Doppelte: Feuert das Nachladen zweimal kurz nacheinander (Scrollen), kam sonst derselbe Block doppelt in den Chat
    const prepend = (older: Message[]) => setMessages((m) => {
      const cur = m.get(id) ?? [];
      const have = new Set(cur.map((x) => x.id));
      const add = older.filter((x) => !have.has(x.id));
      return add.length ? new Map(m).set(id, [...add, ...cur]) : m;
    });
    const older = await api.messages(id, list[0]?.ts);
    if (older.length) { prepend(older); return true; }
    await api.history(id).catch(() => {});
    const again = await api.messages(id, list[0]?.ts);
    if (again.length) prepend(again);
    return again.length > 0;
  }, [messages]);
  const loadOlder = useCallback(async () => {
    if (!active) return false;
    const r = await Promise.all(linkedIds.map((id) => loadOlderOne(id).catch(() => false)));
    return r.some(Boolean);
  }, [active, linkedIds, loadOlderOne]);
  const merged = useMemo(() => {
    if (linkedIds.length < 2) return active ? messages.get(active) : undefined;
    const lists = linkedIds.map((id) => messages.get(id));
    if (!lists[0]) return undefined;
    return lists.flatMap((l) => l ?? []).sort((a, b) => a.ts - b.ts);
  }, [linkedIds, messages, active]);

  // Nach dem Wiederverbinden (z. B. App aus dem Hintergrund geholt): Chatliste und offenen Chat frisch laden
  const refreshRef = useRef<() => void>(() => {});
  refreshRef.current = () => {
    void flushQueue(); // wieder verbunden: Wartendes senden
    api.chats().then((cs) => setChats((cur) => keepChats(cur, cs))).catch(() => {});
    api.accounts().then(setAccounts).catch(() => {});
    loaded.current.clear(); // andere Chats beim Öffnen neu holen
    const id = activeRef.current;
    if (id) {
      loaded.current.add(id);
      api.messages(id).then((ms) => setMessages((m) => {
        const cur = m.get(id), next = keepSame(cur, ms);
        return next === cur ? m : new Map(m).set(id, next);
      })).catch(() => {});
      if (document.visibilityState === 'visible') markReadNow(id);
    }
  };

  const reload = useCallback(async () => {
    const [as, cs] = await Promise.all([api.accounts(), api.sync().catch(() => api.chats())]);
    setAccounts(as);
    setChats((cur) => keepChats(cur, cs));
    if (activeRef.current) { const id = activeRef.current; api.messages(id).then((ms) => setMessages((m) => new Map(m).set(id, keepSame(m.get(id), ms)))).catch(() => {}); }
  }, []);

  // Eigene Nachricht kam nicht über die Live-Verbindung (api.ts own()): diesen Chat direkt vom Server holen
  useEffect(() => {
    const h = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (!id) return;
      api.messages(id).then((ms) => setMessages((m) => new Map(m).set(id, keepSame(m.get(id), ms)))).catch(() => {});
    };
    window.addEventListener('chorus:resync', h);
    return () => window.removeEventListener('chorus:resync', h);
  }, []);

  // Gelöschte Chats verschwinden sofort. Gelöscht wird erst nach der Rückgängig-Frist (undo.ts), bei Fehler kommt der Chat zurück.
  const removeChats = useCallback((ids: string[]) => {
    const all = ids.map((id) => chatsRef.current.get(id)).filter(Boolean) as Chat[];
    const mail = all.length > 0 && all.every((c) => c.network === 'email');
    const n = ids.length;
    setActive((a) => (a && ids.includes(a) ? null : a));
    const label = mail ? (n > 1 ? T('{0} E-Mail-Unterhaltungen im Papierkorb', n) : T('E-Mails in den Papierkorb verschoben'))
      : n > 1 ? T('{0} Chats gelöscht', n) : T('Chat gelöscht');
    undoable(label, async () => {
      const failed: string[] = []; let err = '';
      await Promise.all(ids.map((id) => api.deleteChat(id).catch((e: any) => { failed.push(id); err = e?.message ?? T('Fehler'); })));
      setChats((cs) => { const m = new Map(cs); for (const id of ids) if (!failed.includes(id)) m.delete(id); return m; });
      if (failed.length) notice(T('Löschen fehlgeschlagen{0}', err ? `: ${err}` : ''));
    }, { hide: ids });
  }, []);
  const gone = useUndoHidden();
  // Wieder aufgetauchte (zurückgestellte) Chats zählen ab dem Auftauchen als neu
  const sortTs = (c: Chat) => Math.max(c.lastTs, c.wokeAt ?? 0);
  const sortedChats = useMemo(() => [...chats.values()].filter((c) => !gone.has(c.id)).sort((a, b) => Number(b.pinned) - Number(a.pinned) || sortTs(b) - sortTs(a)), [chats, gone]);
  const unreadTotal = useMemo(() => sortedChats.reduce((n, c) => n + (c.muted || c.archived ? 0 : c.unread), 0), [sortedChats]);
  unreadRef.current = unreadTotal;
  useEffect(() => {
    document.title = unreadTotal ? T('({0}) Chorus', unreadTotal) : 'Chorus';
    applyBadge(unreadTotal);
  }, [unreadTotal]);
  // Die Zahl am App-Symbol setzt auch der Service Worker bei jeder Push (Stand des Servers in dem Moment).
  // Ändert sich in der App danach nichts an der Zahl, blieb die alte stehen (z. B. rote 1, obwohl alles gelesen ist).
  // Deshalb beim Zurückkommen in die App die eigene Zahl immer neu setzen.
  useEffect(() => {
    const again = () => { if (document.visibilityState === 'visible') applyBadge(unreadRef.current); };
    document.addEventListener('visibilitychange', again);
    window.addEventListener('focus', again);
    return () => { document.removeEventListener('visibilitychange', again); window.removeEventListener('focus', again); };
  }, []);
  // Zurück in die App (anderes Fenster/Tab, iPad aus dem Hintergrund), der Chat ist noch offen und es kam inzwischen etwas:
  // jetzt als gelesen melden. Vorher blieb das liegen, wenn die Live-Verbindung nicht neu aufgebaut wurde,
  // und beim Absender wurde die Nachricht nicht als gelesen angezeigt.
  useEffect(() => {
    const back = () => {
      if (document.visibilityState !== 'visible') return;
      for (const id of linkedRef.current) if (chatsRef.current.get(id)?.unread) markReadNow(id);
    };
    document.addEventListener('visibilitychange', back);
    window.addEventListener('focus', back);
    return () => { document.removeEventListener('visibilitychange', back); window.removeEventListener('focus', back); };
  }, [markReadNow]);
  // App offen: alle Benachrichtigungen aus der Mitteilungszentrale nehmen (Waynes Wunsch). Was neu ist, sieht man ja jetzt in der App.
  useEffect(() => {
    const clean = () => {
      if (document.visibilityState !== 'visible') return;
      navigator.serviceWorker?.ready.then((reg) => reg.getNotifications()).then((ns) => { for (const x of ns) x.close(); }).catch(() => {});
    };
    clean();
    document.addEventListener('visibilitychange', clean);
    window.addEventListener('focus', clean);
    return () => { document.removeEventListener('visibilitychange', clean); window.removeEventListener('focus', clean); };
  }, []);

  // Tastaturkürzel (iPad mit Tastatur, Computer): ⌘K Suche, ⌘↑/⌘↓ (oder Alt) voriger/nächster Chat, Esc schließt
  const keysRef = useRef<(e: KeyboardEvent) => void>(() => {});
  const goHomeRef = useRef<() => void>(() => {});
  keysRef.current = (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      setPanel(null); setMine(false); setGallery(null);
      // Ist die Chatliste gerade nicht zu sehen (schmaler Bildschirm, Chat offen), erst zurück zur Liste
      if (active && !document.querySelector<HTMLElement>('.search input')?.offsetParent) { history.replaceState(null, '', location.pathname + location.search); setActive(null); }
      let tries = 0;
      const focusSearch = () => {
        const el = document.querySelector<HTMLInputElement>('.search input');
        if (el?.offsetParent) el.focus(); else if (tries++ < 15) setTimeout(focusSearch, 50);
      };
      setTimeout(focusSearch, 30);
      return;
    }
    if (!solo && (mod || e.altKey) && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const list = sortedChats.filter((c) => !c.archived && c.lastTs > 0);
      if (!list.length) return;
      e.preventDefault();
      const i = list.findIndex((c) => c.id === active);
      const next = list[Math.max(0, Math.min(list.length - 1, i < 0 ? 0 : i + (e.key === 'ArrowDown' ? 1 : -1)))];
      // Im Chat: Adresse ersetzen statt neuen Verlaufseintrag (sonst führt „Zurück“ durch alle durchgeblätterten Chats)
      if (next && next.id !== active) { if (active) { history.replaceState(null, '', '#chat=' + encodeURIComponent(next.id)); setActive(next.id); } else openChat(next.id); }
      return;
    }
    if (e.key === 'Escape' && !e.defaultPrevented) {
      if (document.querySelector('.overlay, .msg-menu, .ai-sheet, .via-menu, .lightbox, .fileview, .ie, .ve')) return; // Menü/KI-Leiste/Bild-, Datei- und Editor-Ansicht schließen sich selbst (erst zurück zum Chat)
      if (panel) { setPanel(null); return; }
      if (readSettings() !== undefined) { closeSettings(); return; }
      if (gallery) { setGallery(null); return; }
      if (mine) { setMine(false); return; }
      // Große Bildschirme: Esc schließt den Chat (nicht beim Schreiben im Textfeld, nicht im eigenen Fenster)
      const t = e.target as HTMLElement | null;
      if (active && !solo && window.innerWidth >= 740 && !t?.closest('input, textarea, [contenteditable]') && !document.querySelector('.msel-bar')) goHomeRef.current();
    }
  };
  useEffect(() => { const h = (e: KeyboardEvent) => keysRef.current(e); window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, []);

  const chat = active ? chats.get(active) ?? null : null;
  const account = chat ? accounts.find((a) => a.id === chat.accountId) : undefined;
  // „Notizen an mich“ ist intern ein eigenes Konto: in Listen, Filtern und Einstellungen nicht als Messenger zeigen
  const nets = useMemo(() => accounts.filter((a) => a.network !== 'notes'), [accounts]);
  const networks = useMemo(() => [...new Set(nets.map((a) => a.network))], [nets]);
  const layout = useNavLayout(networks);
  // Handy: einen Bereich aus der Tableiste oder unter „Mehr“ öffnen
  const goPage = (k: PageKey) => {
    const run = () => {
      if (k === 'archive' || k === 'snoozed') { setTab('chats'); setFilter({ ...filter, archived: k === 'archive', snoozed: k === 'snoozed' }); return; }
      if (k === 'chats') {
        if (filter.archived || filter.snoozed) setFilter({ ...filter, archived: false, snoozed: false });
        else if (tab === 'chats') document.querySelector('.chats')?.closest('.list-scroll')?.scrollTo({ top: 0, behavior: 'smooth' });
      }
      setTab(k);
    };
    if (settingsPage !== undefined) closeSettings(run); else run();
  };
  const tabCurrent: PageKey | 'more' = settingsPage !== undefined ? 'more' : tab === 'chats' ? (filter.archived ? 'archive' : filter.snoozed ? 'snoozed' : 'chats') : tab;
  const problems = nets.filter((a) => a.status.state !== 'connected' && a.status.state !== 'connecting');

  // Chat schließen und die Heute-Seite zeigen (große Bildschirme). Adresse ersetzen statt history.back():
  // Startet die App direkt in einem Chat (#chat=… in der Adresse), gibt es kein Zurück innerhalb von Chorus.
  const goHome = () => {
    setPanel(null); setMine(false); setGallery(null); setSettingsPage(undefined);
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    setActive(null);
  };
  goHomeRef.current = goHome;
  const openBanner = () => {
    if (!banner) return;
    setBanner(null); setBannerHold(false); setQuick('');
    const mm = banner.msgId ? [...messages.values()].flat().find((x) => x.id === banner.msgId) : null;
    if (mm) void openAt(mm); else openChat(banner.chat.id);
  };
  // Kontextspalte rechts (große Bildschirme), ein-/ausblendbar, Zustand bleibt
  const wideSide = useMedia('(min-width: 1100px)');
  const [sideOn, setSideOn] = useState(() => localStorage.getItem('inbox:side') !== '0');
  const toggleSide = useCallback(() => setSideOn((v) => { localStorage.setItem('inbox:side', v ? '0' : '1'); return !v; }), []);
  const showSide = !!chat && sideOn && wideSide && !solo;
  const openPlanned = (p: { chatId: string; messageId?: string | null }) => {
    const m = p.messageId ? [...messages.values()].flat().find((x) => x.id === p.messageId) : null;
    if (m) void openAt(m); else openChat(p.chatId);
  };
  const playing = !!usePlayer().track;
  const planned = usePlanned();
  return (
    <div className={`app ${chat ? 'has-chat' : ''} ${playing ? 'with-player' : ''}${solo ? ' solo' : ''}${showSide ? ' side-on' : ''} tab-${tab}${settingsPage !== undefined ? ' settings-open' : ''}`}>
      {wide && !solo && <Sidebar layout={layout} filter={filter} setFilter={setFilter} chats={sortedChats} accounts={nets} me={server.profile}
        home={!chat} mine={mine} settings={settingsPage !== undefined}
        onHome={goHome} onMine={() => setMine(true)} onSettings={() => (settingsPage === undefined ? openSettings(null) : settingsGo('me', true))}
        onProfile={() => (settingsPage === undefined ? openSettings('me') : settingsGo('me', true))} leaveSettings={(then) => closeSettings(then)} />}
      <PlayerBar chatTitle={(id) => chats.get(id)?.title ?? ''} onOpen={openChat} />
      <ChatList
        chats={sortedChats} accounts={nets} filter={filter} setFilter={setFilter} active={active} onOpen={openChat}
        onAdd={() => setPanel('add')} onNew={() => setPanel('new')} online={online} problems={problems}
        onFixAccount={() => openSettings('konten')} previewOf={previewOf}
        onChats={(cs) => setChats((m) => { const n = new Map(m); for (const c of cs) n.set(c.id, c); return n; })} onRemove={removeChats}
        onOpenMessage={openAt} loading={!chatsLoaded}
      />
      <main className="pane-chat">
        {chat ? (
          <ChatView key={chat.id} chat={chat} account={account} messages={merged} onBack={() => (solo ? window.close() : openChat(null))} loadOlder={loadOlder} solo={solo} side={wideSide && !solo ? { on: sideOn, toggle: toggleSide } : undefined}
            linked={linkedIds.map((id) => chats.get(id)!).filter(Boolean)} accounts={accounts} focus={focus} planned={planned}
            unreadAtOpen={linkedIds.reduce((k, id) => {
              const u = chats.get(id)?.unread ?? 0, o = openUnread.current;
              return k + (o && o.id === id && Date.now() - o.at < 15_000 ? Math.max(o.n, u) : u);
            }, 0)}
            onGallery={() => setGallery({ ids: linkedIds, title: chat.title })} onOpenMessage={openAt}
            onRemove={() => { const id = chat.id; openChat(null); removeChats([id]); }}
            onPatchChat={async (p) => { const c = await api.patchChat(chat.id, p); setChats((cs) => new Map(cs).set(c.id, c)); }}
            onChat={(c) => setChats((cs) => new Map(cs).set(c.id, c))} />
        ) : (
          nets.length > 0 && chatsLoaded ? (
            <Suspense fallback={null}><Today chats={sortedChats} planned={planned} name={server.profile?.name ?? ''} onOpen={openChat} onOpenPlanned={openPlanned}
              onChats={(cs) => setChats((m) => { const n = new Map(m); for (const c of cs) n.set(c.id, c); return n; })} /></Suspense>
          ) : (
          <div className="empty-chat">
            <img src="/icon.svg?v=4" width={72} alt="" />
            <h2>{T('Chorus')}</h2>
            <p>{T('Wähle links einen Chat aus.')}</p>
            {!nets.length && <button className="btn primary" onClick={() => setPanel('add')}>{T('Messenger verbinden')}</button>}
          </div>
          )
        )}
      </main>
      {!wide && tab === 'mine' && !chat && (
        <Suspense fallback={null}><MineSheet asPage chats={chats} name={server.profile?.name ?? ''} onClose={() => setTab('chats')}
          onGallery={(t) => setGallery({ title: t === 'starred' ? T('Gemerkt') : T('Medien, Dateien & Links'), tab: t })}
          onOpenChat={(id) => openChat(id)} onOpenPlanned={openPlanned} /></Suspense>
      )}
      {showSide && chat && (
        <div className="pane-side">
          <Suspense fallback={null}><SidePanel key={chat.id} chat={chat} linked={linkedIds.map((id) => chats.get(id)!).filter(Boolean)} messages={merged} planned={planned}
            onChat={(c) => setChats((cs) => new Map(cs).set(c.id, c))} onGallery={() => setGallery({ ids: linkedIds, title: chat.title })}
            onOpenMessage={(m) => void openAt(m)} onClose={toggleSide} /></Suspense>
        </div>
      )}
      <Suspense fallback={null}>{panel === 'add' && <AccountWizard server={server} accounts={nets} onClose={() => setPanel(null)} />}</Suspense>
      <Suspense fallback={null}>{panel === 'new' && <NewChat chats={sortedChats} accounts={nets} onOpen={openChat} onClose={() => setPanel(null)}
        onFound={(cs) => setChats((m) => { const n = new Map(m); for (const c of cs) if (!n.has(c.id)) n.set(c.id, c); return n; })} />}</Suspense>
      <Lightbox />
      <FileViewer />
      <SaveAsHost />
      <UndoToast />
      {banner && !hoverDev && (
        <button key={banner.n} className="in-app-banner" onClick={openBanner}>
          <Avatar name={banner.chat.alias || banner.chat.title} src={banner.chat.avatar} network={banner.chat.network} size={36} />
          <span className="iab-text"><b>{banner.chat.alias || banner.chat.title}</b><span>{banner.text}</span></span>
        </button>
      )}
      {banner && hoverDev && (
        <div key={banner.n} className={`in-app-banner with-reply${bannerHold ? ' hold' : ''}`} onMouseEnter={holdBanner}
          onMouseLeave={(e) => { if (!e.currentTarget.contains(document.activeElement) || !quick.trim()) { (document.activeElement as HTMLElement | null)?.blur?.(); releaseBanner(); } }}>
          <button className="iab-open" onClick={openBanner}>
            <Avatar name={banner.chat.alias || banner.chat.title} src={banner.chat.avatar} network={banner.chat.network} size={36} />
            <span className="iab-text"><b>{banner.chat.alias || banner.chat.title}</b><span>{banner.text}</span></span>
          </button>
          <form className="iab-reply" onSubmit={(e) => {
            e.preventDefault();
            const t = quick.trim(), c = banner.chat;
            if (!t) return;
            setQuick(''); setBanner(null); setBannerHold(false);
            api.send(c.id, t).then(() => notice(T('An {0} gesendet', c.alias || c.title))).catch((er: any) => notice(er?.message ?? T('Fehler')));
          }}>
            <input value={quick} onChange={(e) => setQuick(e.target.value)} onFocus={holdBanner} placeholder={T('Schnell antworten …')} aria-label={T('Schnell antworten')}
              onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); setQuick(''); setBanner(null); setBannerHold(false); } }} />
            <button type="submit" className="icon-btn small" disabled={!quick.trim()} aria-label={T('Senden')}><Icon name="send" size={16} /></button>
          </form>
        </div>
      )}
      <Suspense fallback={null}>{mine && <MineSheet chats={chats} name={server.profile?.name ?? ''} onClose={() => setMine(false)}
        onGallery={(tab) => setGallery({ title: tab === 'starred' ? T('Gemerkt') : T('Medien, Dateien & Links'), tab })}
        onOpenChat={(id) => { setMine(false); openChat(id); }}
        onOpenPlanned={(p) => {
          setMine(false);
          const m = p.messageId ? [...messages.values()].flat().find((x) => x.id === p.messageId) : null;
          if (m) void openAt(m); else openChat(p.chatId);
        }} />}</Suspense>
      <Suspense fallback={null}>{gallery && <Gallery key={gallery.tab ?? 'media'} tab={gallery.tab} chatIds={gallery.ids} title={gallery.title} chats={chats} onClose={() => setGallery(null)} onOpen={(m) => void openAt(m)} />}</Suspense>
      <Suspense fallback={null}>{settingsPage !== undefined && <Settings page={settingsPage} wide={wide} onGo={settingsGo} onBack={settingsBack}
        server={server} accounts={nets} onOpenChat={(id) => closeSettings(() => openChat(id))} onClose={() => closeSettings()} onAdd={() => setPanel('add')}
        onLocked={onLocked} onProfileChanged={onRefresh} onReload={reload}
        more={layout.more} onMore={(k) => goPage(k as PageKey)} />}</Suspense>
      {!wide && !solo && (!chat || settingsPage !== undefined) && (
        <TabBar layout={layout} current={tabCurrent} unread={unreadTotal}
          onTab={(t) => {
            if (t === 'more') { if (settingsPage === undefined) openSettings(null); else if (settingsPage) closeSettings(() => openSettings(null)); return; }
            goPage(t);
          }} />
      )}
    </div>
  );
}

/** Zahl am App-Symbol. setAppBadge() ohne Zahl zeigt einen Punkt, deshalb bei 0 ausdrücklich löschen */
function applyBadge(n: number) {
  const nav = navigator as any;
  (n ? nav.setAppBadge?.(n) : nav.clearAppBadge?.())?.catch?.(() => {});
}

/** Mitteilungen eines Chats (tag = Chat-ID) bzw. alle schließen */
function closeNotifications(tag?: string | null) {
  navigator.serviceWorker?.ready.then((reg) => reg.getNotifications(tag ? { tag } : undefined))
    .then((ns) => { for (const x of ns) x.close(); }).catch(() => {});
}

function notify(chat: Chat, m: Message) {
  if (localStorage.getItem('inbox:push') === '1') return; // kommt per Push vom Server
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const body = chat.kind === 'direct' ? previewOf(m) : `${m.senderName}: ${previewOf(m)}`;
  navigator.serviceWorker?.ready.then((reg) => reg.showNotification(chat.title, { body, tag: chat.id, data: { chatId: chat.id }, icon: '/icon-192.png' }))
    .catch(() => new Notification(chat.title, { body, tag: chat.id }));
}
