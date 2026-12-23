import { createPortal } from 'react-dom';
import { haptic } from '../haptics';
import { saveAttachment, TARGET_LABEL, targetsFor, useStorage } from '../storageState';
import { openSaveAs } from './NextcloudBrowser';
import { openFile, standalone } from './FileViewer';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, attachmentUrl, type Account, type Chat, type Message, type Planned } from '../api';
import { WhenPicker, whenLabel } from './WhenPicker';
import { NETWORKS, QUICK_REACTIONS, adjLang, dayLabel } from '../util';
import { undoable, useUndoHidden } from '../undo';
import { Tip } from './Tip';
import { isSnoozed, snoozeChats, unsnoozeChats } from '../snooze';
import { TranslateSheet } from './TranslateSheet';
import { ChatThemeSheet } from './ChatThemeSheet';
import { chatThemeStyle, loadChatTheme } from '../bubbles';
import { Avatar } from './Rail';
import { Icon } from './Icon';
import { MessageBubble, albumable, previewOf } from './Message';
import { Composer } from './Composer';
import { EmojiPicker, sameEmoji, showEmoji } from './EmojiPicker';
import { AiPanel } from './AiPanel';
import { OrganizeSheet } from './OrganizeSheet';
import { useExit } from '../useExit';
import { useAi } from '../aiState';
import { ContactSheet } from './ContactSheet';
import { MessageInfo } from './MessageInfo';
import { ReactionSheet } from './ReactionSheet';
import { ForwardSheet } from './ForwardSheet';
import { outbox, useOutbox, type Outgoing } from '../outbox';
import { rise, takeRise } from '../sendAnim';
import { T, locale } from '../i18n';
import { animoji, useTypingAny } from '../effects';

const TTLS: [number, string][] = [[0, T('Nie')], [3600, T('1 Std.')], [86400, T('1 Tag')], [7 * 86400, T('1 Woche')], [30 * 86400, T('30 Tage')]];

/** „Englisch“ → „Englischen“ (aus dem Englischen) */

export function ChatView({ chat, account, messages: allMessages, onBack, loadOlder, onPatchChat, onChat, linked = [chat], accounts = [], focus, planned = [], onGallery, onOpenMessage, onRemove, solo, side, unreadAtOpen: unreadProp }: {
  /** Ungelesene beim Antippen. Die App setzt den Zähler schon vor dem Öffnen auf 0 (iOS-Standbild), deshalb kommt die Zahl von dort. */
  unreadAtOpen?: number;
  /** Große Bildschirme: Kontextspalte rechts ein-/ausblenden */
  side?: { on: boolean; toggle: () => void };
  /** Chat läuft in einem eigenen Fenster (Zurück schließt das Fenster) */
  solo?: boolean;
  chat: Chat; account?: Account; messages?: Message[]; onBack: () => void; loadOlder: () => Promise<boolean>;
  linked?: Chat[]; accounts?: Account[]; focus?: { id: string; remoteId: string; n: number } | null; planned?: Planned[];
  onGallery?: () => void; onOpenMessage?: (m: Message) => void; onRemove: () => void;
  onPatchChat: (p: Partial<Pick<Chat, 'pinned' | 'muted' | 'archived'>>) => Promise<void>; onChat: (c: Chat) => void;
}) {
  const [contact, setContact] = useState(false);
  useEffect(() => { // „Profil“ in der Kontextspalte
    const h = (e: Event) => { if ((e as CustomEvent<string>).detail === chat.id) setContact(true); };
    window.addEventListener('chorus:contact', h);
    return () => window.removeEventListener('chorus:contact', h);
  }, [chat.id]);
  // Nachrichten, deren Löschen noch rückgängig gemacht werden kann, schon ausblenden
  const hiddenIds = useUndoHidden();
  const messages = useMemo(() => hiddenIds.size && allMessages ? allMessages.filter((m) => !hiddenIds.has(m.id)) : allMessages, [allMessages, hiddenIds]);
  // Gezeichnet wird nur ein Fenster ab einer Startnachricht (anfangs die neuesten ~90, mindestens alle Ungelesenen).
  // Neue Nachrichten kommen unten dazu, beim Hochscrollen wächst das Fenster in Schritten. Lange Verläufe bleiben so flüssig.
  const startRef = useRef<string | null>(null);
  const fullRef = useRef(false);
  const [winTick, setWinTick] = useState(0);
  const openUnread = useRef(unreadProp ?? linked.reduce((k, c) => k + (c.unread || 0), 0));
  const firstWindow = useRef(Math.max(WINDOW, openUnread.current + 30));
  const shown = useMemo(() => {
    if (!messages) return messages;
    let i = startRef.current ? messages.findIndex((m) => m.id === startRef.current) : -1;
    // Zeigte das Fenster schon alles und kamen ältere vom Server dazu (Hochscrollen), diese auch zeigen
    if (i < 0 || fullRef.current) { i = fullRef.current ? 0 : Math.max(0, messages.length - firstWindow.current); startRef.current = messages[i]?.id ?? null; }
    fullRef.current = i === 0;
    return i > 0 ? messages.slice(i) : messages;
  }, [messages, winTick]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Fenster nach oben erweitern; false = es ist schon alles Geladene sichtbar */
  const growWindow = (to?: number) => {
    if (!messages) return false;
    const i = messages.findIndex((m) => m.id === startRef.current);
    if (i <= 0) return false;
    startRef.current = messages[Math.max(0, Math.min(i - WINDOW_STEP, to ?? Infinity))].id;
    setWinTick((t) => t + 1);
    return true;
  };
  const scroller = useRef<HTMLDivElement>(null);
  // Kopf (+ Pin-Leiste) liegt glasig über der Liste; ihre Höhe wird als --top-h zum Abstand oben.
  const topRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const t = topRef.current, v = t?.parentElement;
    if (!t || !v) return;
    const set = () => v.style.setProperty('--top-h', `${t.offsetHeight}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(t);
    return () => ro.disconnect();
  }, []);
  // Eingabeleiste liegt ebenfalls glasig über den Nachrichten: ihre Höhe als --dock-h.
  const dockRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const d = dockRef.current, v = d?.parentElement;
    if (!d || !v) return;
    let last = -1;
    const set = () => {
      const h = d.offsetHeight; // KI-Fenster liegt absolut darüber und zählt nicht mit
      if (h === last) return;
      last = h;
      const el = scroller.current;
      const wasBottom = !!el && el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      v.style.setProperty('--dock-h', `${h}px`);
      if (el && wasBottom) el.scrollTop = el.scrollHeight;
    };
    set();
    const ro = new ResizeObserver(set);
    ro.observe(d);
    return () => ro.disconnect();
  }, []);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [menu, setMenu] = useState<{ m: Message; x: number; y: number; picker?: boolean; more?: boolean } | null>(null);
  // Erlaubte Reaktionen je Chat (Telegram-Gruppen schränken das ein); undefined = noch nicht geladen
  const [, setAllowedTick] = useState(0);
  const menuChat = menu?.m.chatId;
  useEffect(() => {
    if (!menuChat || allowedCache.has(menuChat)) return;
    allowedCache.set(menuChat, null);
    api.allowedReactions(menuChat).then((r) => { allowedCache.set(menuChat, r.allowed); setAllowedTick((t) => t + 1); }).catch(() => allowedCache.delete(menuChat));
  }, [menuChat]);
  const [headMenu, setHeadMenu] = useState(false);
  const headMenuRef = useRef<HTMLDivElement>(null);
  // Schließen bei Tipp/Klick außerhalb. Eine .menu-catcher-Fläche geht hier nicht: der Glas-Kopf
  // (backdrop-filter) ist Bezugsrahmen für position:fixed, die Fläche deckte nur den Kopf ab.
  useEffect(() => {
    if (!headMenu) return;
    const swallow = (e: Event) => { e.preventDefault(); e.stopPropagation(); };
    const down = (e: PointerEvent) => {
      if (headMenuRef.current?.contains(e.target as Node)) return;
      setHeadMenu(false);
      // Der Tipp schließt nur das Menü und löst darunter nichts aus (wie vorher die Fangfläche)
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 600);
    };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setHeadMenu(false); } };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', down, true); document.removeEventListener('keydown', key, true); };
  }, [headMenu]);
  // Notizen an mich: Lebensdauer neuer Notizen (gilt für alle Geräte)
  const notes = chat.network === 'notes';
  const [ttl, setTtl] = useState(0);
  useEffect(() => { if (notes) api.notes().then((r) => setTtl(r.ttl)).catch(() => {}); }, [notes, headMenu]);
  const [toast, setToast] = useState('');
  const [loadingOld, setLoadingOld] = useState(false);
  const loadingRef = useRef(false);
  const exhausted = useRef<string | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [aiOpen, setAiOpen] = useState(false);
  const aiAnim = useExit(aiOpen, 240);
  const menuAnim = useExit(!!menu, 180);
  const [menuShown, setMenuShown] = useState<typeof menu>(null);
  // Menü nach dem Rendern mit seiner echten Größe in den sichtbaren Bereich schieben (Höhe hängt von den Einträgen ab)
  const menuBox = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = menuBox.current, m = menu ?? menuShown;
    if (!box || !m) return;
    const place = () => {
      const vv = window.visualViewport;
      const vw = vv?.width ?? window.innerWidth, vh = vv?.height ?? window.innerHeight, oy = vv?.offsetTop ?? 0, ox = vv?.offsetLeft ?? 0;
      box.style.maxHeight = `${vh - 16}px`;
      if (window.innerWidth < 640) { if (menu) liftBubble(m.m.id, oy + vh - 8 - box.offsetHeight); return; } // unten als Blatt, nur Höhe begrenzen
      // offsetWidth/-Height statt getBoundingClientRect: die Einblend-Animation skaliert, das würde zu klein messen
      const w = box.offsetWidth, h = box.offsetHeight;
      box.style.left = `${Math.max(ox + 8, Math.min(m.x, ox + vw - w - 8))}px`;
      box.style.top = `${Math.max(oy + 8, Math.min(m.y, oy + vh - h - 8))}px`;
    };
    place();
    // Die Emoji-Auswahl lädt ihre Liste erst nach dem Öffnen und wird dann größer: neu einpassen (Mac: ragte unten/rechts heraus)
    const ro = new ResizeObserver(place);
    ro.observe(box);
    // iPhone: Die Tastatur schließt nach dem Öffnen noch (visualViewport ändert sich, der Chat springt dabei ans Ende)
    const vv = window.visualViewport, el = scroller.current;
    window.addEventListener('resize', place);
    vv?.addEventListener('resize', place);
    el?.addEventListener('scroll', place);
    return () => { ro.disconnect(); window.removeEventListener('resize', place); vv?.removeEventListener('resize', place); el?.removeEventListener('scroll', place); };
  }, [menu, menuShown, menuAnim.mounted]); // das Menü erscheint erst einen Durchgang nach menu (menuShown/useExit)
  // Handy: Das Menü liegt unten als Blatt und verdeckte die Nachricht, auf die man reagieren will. Den Chat so weit
  // anheben, dass die Blase über dem Blatt steht (per transform: geht auch, wenn der Chat schon ganz unten ist).
  const lift = useRef(0);
  const liftBubble = (id: string, sheetTop: number) => {
    const box = inner.current, row = box?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
    if (!box || !row) return;
    const r = row.getBoundingClientRect();
    // Lage ohne die bisherige Anhebung; während des Übergangs zählt die gerade gezeichnete Verschiebung, nicht das Ziel
    const now = -new DOMMatrixReadOnly(getComputedStyle(box).transform === 'none' ? undefined : getComputedStyle(box).transform).m42;
    const top = r.top + now, bottom = r.bottom + now;
    const head = topRef.current?.getBoundingClientRect().bottom ?? scroller.current?.getBoundingClientRect().top ?? 0;
    // Lange Blasen: lieber den Anfang sichtbar lassen als ihn unter den Kopf schieben
    const next = Math.round(Math.max(0, Math.min(bottom - (sheetTop - 12), top - head - 8)));
    if (Math.abs(next - lift.current) < 1) return;
    lift.current = next;
    box.style.transition = 'transform .3s var(--ease-out)';
    box.style.transform = next ? `translateY(${-next}px)` : '';
  };
  useEffect(() => {
    if (menu || !lift.current || !inner.current) return;
    lift.current = 0;
    inner.current.style.transform = '';
  }, [menu]);
  useEffect(() => { if (menu) setMenuShown(menu); }, [menu]);
  useEffect(() => {
    if (!aiOpen) return;
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setAiOpen(false);
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [aiOpen]);
  const [inject, setInject] = useState<{ text: string; n: number; append?: boolean } | null>(null);
  // Von außen (Kontextspalte, Heute-Seite) Text ins Eingabefeld geben
  useEffect(() => {
    const h = (e: Event) => { const d = (e as CustomEvent<{ chatId: string; text: string; append?: boolean }>).detail; if (d?.chatId === chat.id) setInject({ text: d.text, append: d.append, n: Date.now() }); };
    window.addEventListener('chorus:inject', h);
    return () => window.removeEventListener('chorus:inject', h);
  }, [chat.id]);
  // Mehrfachauswahl (Shift-/⌘-Klick oder „Auswählen“ im Menü): null = keine Auswahl
  const [sel, setSel] = useState<Set<string> | null>(null);
  const selAnchor = useRef<string | null>(null);
  useEffect(() => {
    if (!sel) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.overlay, .modal-bg')) { e.preventDefault(); setSel(null); } };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [sel]);
  const [draftEmpty, setDraftEmpty] = useState(true);
  const ai = useAi();
  // Transkribieren ist ein ausdrücklicher Klick pro Nachricht: braucht nur den ElevenLabs-Schlüssel, nicht die KI-Freigabe des Chats
  // (sonst fehlte der Knopf in Chats ohne KI-Opt-in, z. B. bei zusammengeführten WhatsApp-Kontakten).
  const canTranscribe = !!ai?.features.transcribe;
  const [organizeFor, setOrganizeFor] = useState<Message | null>(null);
  // „Was hab ich verpasst?“: Zahl der Ungelesenen beim Öffnen merken (danach gilt der Chat als gelesen)
  const [missed, setMissed] = useState<{ n: number; text?: string; busy?: boolean } | null>(() => {
    const n = openUnread.current;
    return n >= CATCHUP_MIN ? { n } : null;
  });
  // Beim Öffnen mit Ungelesenen: an die erste neue Nachricht springen (Trennlinie „Neue Nachrichten“) statt ganz nach unten
  const unreadAtOpen = openUnread;
  const firstNew = useRef<string | null | undefined>(undefined);
  // Erst rechnen, wenn der Verlauf aktuell ist: Ein aufgehobener Stand (App war eingefroren) kennt die neuesten Nachrichten
  // noch nicht, die Linie landete dann zu weit oben. Spätestens nach 3 s mit dem, was da ist.
  const lastTsAtOpen = useRef(Math.max(0, ...linked.map((c) => c.lastTs || 0)));
  const [waitOver, setWaitOver] = useState(false);
  useEffect(() => { const t = setTimeout(() => setWaitOver(true), 3000); return () => clearTimeout(t); }, []);
  const fresh = !!messages?.length && (waitOver || messages[messages.length - 1].ts >= lastTsAtOpen.current - 1000);
  if (firstNew.current === undefined && fresh) {
    const n = focus ? 0 : unreadAtOpen.current;
    const ins = n > 0 ? messages.filter((m) => !m.fromMe) : [];
    firstNew.current = ins.length ? ins[Math.max(0, ins.length - n)].id : null;
  }
  const newSep = useRef<HTMLDivElement>(null);
  const jumpedNew = useRef(false);
  const anchorNew = useRef(false); // bis zur ersten Berührung an der Trennlinie halten (Bilder darüber laden nach)
  const toNewSep = () => {
    const el = scroller.current, sep = newSep.current;
    if (!el || !sep) return false;
    const topH = parseFloat(getComputedStyle(el).getPropertyValue('--top-h')) || 0;
    el.scrollTop += sep.getBoundingClientRect().top - el.getBoundingClientRect().top - topH - 8;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    bottomRef.current = bottom;
    setAtBottom(bottom);
    return true;
  };
  const prevLen = useRef(0);
  const prevFirst = useRef<string | null>(null);
  const prevHeight = useRef(0);

  const pending = useOutbox(chat.id);
  const prevPending = useRef(0);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pending.length) el.scrollTop = el.scrollHeight;
    // Neue Datei-/Sprachblasen (kommen nur vom eigenen Senden): aus dem Eingabefeld aufsteigen lassen
    if (el && pending.length > prevPending.current) [...el.querySelectorAll('.msg.pending')].slice(prevPending.current - pending.length).forEach(rise);
    prevPending.current = pending.length;
  }, [pending.length]);
  const byRemote = useMemo(() => new Map((messages ?? []).map((m) => [m.remoteId, m])), [messages]);
  const group = chat.kind !== 'direct';
  // Zusammengeführter Kontakt: Senden über den im Kontaktprofil gewählten Messenger, sonst über den, über den zuletzt etwas kam
  const multi = linked.length > 1;
  const netOf = useMemo(() => new Map(linked.map((c) => [c.id, c.network])), [linked]);
  const via = linked.find((c) => c.sendVia)?.sendVia ?? null;
  const lastIn = useMemo(() => [...(messages ?? [])].reverse().find((m) => !m.fromMe)?.chatId, [messages]);
  const sendChat = linked.find((c) => c.id === (via ?? lastIn)) ?? chat;
  const sendAccount = multi ? accounts.find((a) => a.id === sendChat.accountId) : account;
  const connected = sendAccount?.status.state === 'connected';
  const ids = useMemo(() => new Set(linked.map((c) => c.id)), [linked]);
  const mine = planned.filter((p) => ids.has(p.chatId));
  const scheduled = mine.filter((p) => p.kind === 'send' && !hiddenIds.has(p.id));
  const reminders = useMemo(() => new Map(mine.filter((p) => p.kind === 'remind' && p.messageId).map((p) => [p.messageId!, p.at])), [mine]);
  const [showPlanned, setShowPlanned] = useState(false);
  const [remindFor, setRemindFor] = useState<Message | null>(null);
  const [snoozeAsk, setSnoozeAsk] = useState(false);
  // Schwebendes Datum oben beim Scrollen (Tag der obersten sichtbaren Nachricht); nach 1,2 s Ruhe ausblenden.
  // Ausgeblendet, solange der echte Trenner dieses Tages direkt darunter zu sehen ist (sonst doppelt).
  const [dayFloat, setDayFloat] = useState<{ text: string; on: boolean }>({ text: '', on: false });
  const dayTimer = useRef(0);
  const dayRaf = useRef(0);
  const userScroll = useRef(0);
  useEffect(() => {
    const el = scroller.current; if (!el) return;
    const mark = () => { userScroll.current = Date.now(); };
    for (const ev of ['touchmove', 'wheel', 'keydown']) el.addEventListener(ev, mark, { passive: true });
    return () => { for (const ev of ['touchmove', 'wheel', 'keydown']) el.removeEventListener(ev, mark); };
  }, []);
  const updateDayFloat = (el: HTMLElement) => {
    cancelAnimationFrame(dayRaf.current);
    dayRaf.current = requestAnimationFrame(() => {
      const topH = parseFloat(getComputedStyle(el).getPropertyValue('--top-h')) || 0;
      const line = el.scrollTop + topH + 8;
      let text = '', next: HTMLElement | null = null;
      for (const d of el.querySelectorAll<HTMLElement>('.day')) {
        if (d.offsetTop <= line) text = d.textContent ?? ''; else { next = d; break; }
      }
      // Der nächste Trenner rückt gerade an die Anzeige heran: Platz machen
      const near = !!next && next.offsetTop - line < 28;
      const show = !!text && !near && Date.now() - userScroll.current < 1500; // nur bei eigenem Scrollen, nicht beim Öffnen
      setDayFloat((p) => (p.text === text && p.on === show ? p : { text, on: show }));
      clearTimeout(dayTimer.current);
      dayTimer.current = window.setTimeout(() => setDayFloat((p) => (p.on ? { ...p, on: false } : p)), 1200);
    });
  };
  const [forward, setForward] = useState<Message[] | null>(null);
  const tr = chat.translate;
  const [trSheet, setTrSheet] = useState(false);
  const [themeSheet, setThemeSheet] = useState(false);
  const [theme, setTheme] = useState(() => loadChatTheme(chat.id));
  useEffect(() => {
    setTheme(loadChatTheme(chat.id));
    const h = () => setTheme(loadChatTheme(chat.id));
    window.addEventListener('chorus:theme', h);
    return () => window.removeEventListener('chorus:theme', h);
  }, [chat.id]);

  // Scrollposition: unten bleiben bei neuen Nachrichten, Position halten beim Nachladen
  const prevLast = useRef<string | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !shown) return;
    const first = shown[0]?.id ?? null;
    if (prevLen.current && shown.length > prevLen.current && (first !== prevFirst.current || shown.at(-1)?.id === prevLast.current)) {
      el.scrollTop = el.scrollHeight - prevHeight.current + el.scrollTop; // älteres oben eingefügt (bei verknüpften Chats auch mittendrin)
    } else if (!jumpedNew.current && firstNew.current && !userScroll.current && toNewSep()) {
      jumpedNew.current = true;
      anchorNew.current = true;
    } else if (prevLen.current === 0 || atBottom || (shown.at(-1)?.fromMe && shown.at(-1)?.id !== prevLast.current)) {
      // Nur bei einer wirklich neuen eigenen Nachricht nach unten springen, nicht bei jeder Aktualisierung
      // (Lesebestätigung, Reaktion …), sonst reißt es einen beim Hochscrollen immer wieder nach unten
      el.scrollTop = el.scrollHeight;
    }
    const last = shown.at(-1);
    if (prevLen.current && last?.fromMe && last.id !== prevLast.current && takeRise()) rise(el.querySelector(`[data-remote="${CSS.escape(last.remoteId)}"]`));
    prevLast.current = last?.id ?? null;
    prevLen.current = shown.length;
    prevFirst.current = first;
    prevHeight.current = el.scrollHeight;
  }, [shown, waitOver]); // eslint-disable-line react-hooks/exhaustive-deps

  // Bilder/Vorschauen laden nach: unten bleiben, statt dass der Chat ruckelnd nach oben rutscht
  const inner = useRef<HTMLDivElement>(null);
  const bottomRef = useRef(true);
  bottomRef.current = atBottom;
  useEffect(() => {
    const el = scroller.current, box = inner.current;
    if (!el || !box || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => { if (anchorNew.current) toNewSep(); else if (bottomRef.current) el.scrollTop = el.scrollHeight; prevHeight.current = el.scrollHeight; });
    ro.observe(box);
    ro.observe(el); // Tastatur auf/zu: Chat bleibt unten und gleitet mit
    return () => ro.disconnect();
  }, []);

  const onScroll = useCallback(async () => {
    const el = scroller.current!;
    updateDayFloat(el);
    prevHeight.current = el.scrollHeight;
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
    // Ältere Nachrichten nachladen. Gibt es keine mehr (z. B. Signal ohne alten Verlauf), nicht immer wieder fragen:
    // jedes erfolglose Nachladen ließ den Chat oben springen.
    if (el.scrollTop < 200 && growWindow()) return;
    if (el.scrollTop < 200 && !loadingRef.current && messages?.length && exhausted.current !== chat.id) {
      loadingRef.current = true;
      const t = setTimeout(() => setLoadingOld(true), 300); // Hinweis nur, wenn es dauert
      const more = await loadOlder().catch(() => false);
      clearTimeout(t); setLoadingOld(false);
      if (!more) exhausted.current = chat.id;
      loadingRef.current = false;
    }
  }, [loadOlder, messages, chat.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const storage = useStorage();
  const flash = (t: string) => { setToast(t); setTimeout(() => setToast(''), 2500); };
  const guard = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e: any) { flash(e.message ?? T('Fehler')); } };

  // Feste Funktionen für die Blasen: Sonst zeichnet jede Kleinigkeit (auch eine Nachricht in einem anderen Chat) alle Blasen neu
  const react = useCallback((m: Message, emoji: string | null) => { haptic(); if (emoji) animoji(m.id, emoji); void api.react(m.id, emoji).catch((e: any) => flash(e.message ?? T('Fehler'))); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const openMenu = useCallback((mm: Message, p: { x: number; y: number }) => {
    // Offene Tastatur (iPhone) zuerst schließen: sonst lag das Menü dahinter und der Chat ließ sich nicht mehr schieben
    const a = document.activeElement as HTMLElement | null;
    if (a && matchMedia('(pointer: coarse)').matches && (a.isContentEditable || a.tagName === 'INPUT' || a.tagName === 'TEXTAREA')) a.blur();
    setMenu({ m: mm, ...p });
  }, []);
  const transcribe = useCallback((m: Message) => api.ai.transcribe(m.id).then(() => {}).catch((e: any) => flash(e.message ?? T('Fehler'))), []);
  const catchUp = async () => {
    if (!missed || missed.busy) return;
    if (!chat.aiEnabled) {
      if (!confirm(T('Für die Zusammenfassung gehen die neuen Nachrichten dieses Chats an die KI. KI für diesen Chat erlauben?'))) return;
      try { onChat(await api.ai.setChat(chat.id, true)); } catch (e: any) { flash(e.message ?? T('Fehler')); return; }
    }
    setMissed({ ...missed, busy: true });
    try { setMissed({ n: missed.n, text: (await api.ai.catchUp(chat.id, missed.n)).text }); }
    catch (e: any) { flash(e.message ?? T('Fehler')); setMissed({ n: missed.n }); }
  };
  const jump = useCallback((remoteId: string) => {
    const el = scroller.current?.querySelector(`[data-remote="${CSS.escape(remoteId)}"]`);
    if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1200); }
  }, []);

  // Angepinnte Nachrichten (nur in Chorus): Leiste oben, Antippen springt hin und zeigt danach die nächste
  const linkKey = linked.map((c) => c.id).join(',');
  const [pins, setPins] = useState<Message[]>([]);
  const [pinIdx, setPinIdx] = useState(0);
  useEffect(() => {
    let off = false;
    api.pinned(linkKey.split(',')).then((r) => { if (!off) setPins(r); }).catch(() => {});
    return () => { off = true; };
  }, [linkKey]);
  useEffect(() => {
    if (!messages) return;
    setPins((ps) => {
      let next = ps;
      for (const m of messages) {
        const i = next.findIndex((p) => p.id === m.id);
        if (m.pinnedAt && !m.deleted) { if (i < 0) next = [m, ...next]; else if (next[i] !== m) next = next.map((p) => (p.id === m.id ? m : p)); }
        else if (i >= 0) next = next.filter((p) => p.id !== m.id);
      }
      return next === ps ? ps : [...next].sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
    });
  }, [messages]);
  const pin = pins.length ? pins[pinIdx % pins.length] : null;
  const openPin = () => {
    if (!pin) return;
    if (scroller.current?.querySelector(`[data-remote="${CSS.escape(pin.remoteId)}"]`)) jump(pin.remoteId);
    else onOpenMessage?.(pin);
    setPinIdx((i) => (i + 1) % pins.length);
  };

  // Gesprungen aus Suche, Galerie oder Erinnerung
  useEffect(() => {
    if (!focus || !messages?.some((m) => m.id === focus.id)) return;
    const fi = messages.findIndex((m) => m.id === focus.id);
    if (shown && !shown.some((m) => m.id === focus.id)) { growWindow(Math.max(0, fi - 10)); return; } // nach dem Erweitern läuft der Effekt erneut
    requestAnimationFrame(() => requestAnimationFrame(() => jump(focus.remoteId)));
  }, [focus?.n, messages?.length, shown?.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Gruppen: Profilbilder der Absender (wie bei Signal neben der ersten Nachricht einer Folge)
  const [senderAv, setSenderAv] = useState<Record<string, string>>({});
  const sendersKey = useMemo(() => group ? [...new Set((messages ?? []).filter((m) => !m.fromMe).map((m) => m.senderId))].sort().join('|') : '', [group, messages]);
  useEffect(() => {
    if (!group) { setSenderAv({}); return; }
    let alive = true; let timer = 0;
    const load = (tries: number) => api.senderAvatars(chat.id).then((r) => {
      if (!alive) return;
      setSenderAv((old) => JSON.stringify(old) === JSON.stringify(r.avatars) ? old : r.avatars);
      // Fehlende Bilder holt der Server langsam nach: ein paar Mal später erneut nachsehen
      if (r.pending && tries < 3) timer = window.setTimeout(() => load(tries + 1), 20_000 * (tries + 1));
    }).catch(() => {});
    load(0);
    return () => { alive = false; clearTimeout(timer); };
  }, [chat.id, group, sendersKey]);

  const items = useMemo(() => {
    const out: { m: Message; day?: string; showName: boolean; album?: Message[] }[] = [];
    let lastDay = '', lastSender = '';
    for (const m of shown ?? []) {
      const d = new Date(m.ts).toDateString();
      const day = d !== lastDay ? dayLabel(m.ts) : undefined;
      // Mehrere Fotos kurz hintereinander (z. B. WhatsApp schickt jedes einzeln): an die vorige Blase anhängen
      const prev = out[out.length - 1];
      const tail = prev?.album?.[prev.album.length - 1] ?? prev?.m;
      if (prev && tail && !day && m.senderId === tail.senderId && m.fromMe === tail.fromMe && m.ts - tail.ts < 3 * 60_000
        && albumable(m) && (prev.album ? true : albumable(prev.m, true))) {
        prev.album = [...(prev.album ?? [prev.m]), m];
        continue;
      }
      out.push({ m, day, showName: !!day || m.senderId !== lastSender });
      lastDay = d; lastSender = m.senderId;
    }
    return out;
  }, [shown]);

  // Blase gewischt: rechts = antworten (Tastatur gleich in der Geste öffnen, sonst lässt iOS sie zu), links = Infos
  const [infoFor, setInfoFor] = useState<Message | null>(null);
  const [reactFor, setReactFor] = useState<string[] | null>(null);
  const showReactions = useCallback((ms: Message[]) => setReactFor(ms.map((x) => x.id)), []);
  const swipe = useCallback((m: Message, dir: 'reply' | 'info') => {
    if (dir === 'info') { setInfoFor(m); return; }
    setReplyTo(m); setEditing(null);
    document.querySelector<HTMLTextAreaElement>('.composer-wrap textarea:not(:disabled)')?.focus();
  }, []);

  const shownRef = useRef(shown);
  shownRef.current = shown;
  const select = useCallback((ms: Message[], range: boolean) => {
    const ids = ms.map((x) => x.id);
    setSel((cur) => {
      const next = new Set(cur ?? []);
      const list = shownRef.current ?? [];
      const a = selAnchor.current ? list.findIndex((x) => x.id === selAnchor.current) : -1;
      const b = list.findIndex((x) => x.id === ids[0]);
      if (range && a >= 0 && b >= 0) {
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (!list[i].deleted) next.add(list[i].id);
        for (const id of ids) next.add(id);
      } else if (ids.every((id) => next.has(id))) ids.forEach((id) => next.delete(id));
      else ids.forEach((id) => next.add(id));
      selAnchor.current = ids[0];
      return next.size ? next : null;
    });
  }, []);

  // Wie bei iMessage: Wer im Verlauf mit dem Finger nach unten wischt (also nach oben scrollt), schließt die Tastatur
  const touchY = useRef<number | null>(null);
  const touchStart = (e: React.TouchEvent) => { anchorNew.current = false; touchY.current = e.touches[0]?.clientY ?? null; };
  const touchMove = (e: React.TouchEvent) => {
    const y = e.touches[0]?.clientY;
    if (touchY.current == null || y == null || y - touchY.current < 12) return;
    touchY.current = null;
    const a = document.activeElement as HTMLElement | null;
    if (a?.matches('textarea, input')) a.blur();
  };

  return (
    <div className={`chat-view${theme.bg ? ' own-bg' : ''}${pin ? ' has-pin' : ''}`} style={chatThemeStyle(theme) as React.CSSProperties | undefined} data-net={chat.network} onDragOver={(e) => e.preventDefault()}>
      <div className="chat-glass-top" ref={topRef}>
      <header className={`chat-head${chat.network === 'email' ? ' mail' : ''}`}>
        <button className="icon-btn back" onClick={onBack} aria-label={T('Zurück')}><Icon name="back" /></button>
        <button className="chat-head-who" onClick={() => setContact(true)} aria-label={T('Profil anzeigen')}>
        <Avatar name={chat.peer?.name ?? chat.title} size={40} src={chat.avatar} />
        <div className="chat-head-main">
          <b>{chat.title}</b>
          <small>{chat.peer ? <><span className="dot" style={{ background: NETWORKS.email.color }} />{chat.peer.name !== chat.peer.id ? chat.peer.name : chat.peer.id}</> : multi ? linked.map((c) => <Fragment key={c.id}><span className="dot" style={{ background: NETWORKS[c.network].color }} />{NETWORKS[c.network].name} </Fragment>) : notes ? <>{T('Nur für dich, auf allen Geräten')}{ttl ? ` · ⏳ ${TTLS.find((x) => x[0] === ttl)?.[1] ?? ''}` : ''}</> : <><span className="dot" style={{ background: NETWORKS[chat.network].color }} />{NETWORKS[chat.network].name}{account && account.label !== NETWORKS[chat.network].name ? ` · ${account.label}` : ''}</>}{!connected && T(' · nicht verbunden')}{chat.quiet && <span title={T('Unsichtbar lesen')}> · 🔒</span>}{tr?.on && <span> · 🌐 {tr.langName ?? T('Übersetzung an')}</span>}{chat.autopilot?.on && <span className="autopilot-tag"> {T('· 🤖 Autobot (')}{chat.autopilot.max - chat.autopilot.used} {T('übrig)')}</span>}</small>
        </div>
        </button>
        {side && <button className={`icon-btn side-toggle${side.on ? ' on' : ''}`} onClick={side.toggle} aria-label={T('Infos zum Chat')} title={side.on ? T('Infospalte ausblenden') : T('Infospalte einblenden')}><Icon name="info" /></button>}
        <button className={`icon-btn ai-compose ${aiOpen ? 'on' : ''}`} onClick={() => setAiOpen((v) => !v)} aria-label={T('KI-Assistent')} title={T('KI: Nachricht schreiben lassen, zusammenfassen, Antworten vorschlagen')}><Icon name="sparkle" /></button>
        <div className="menu-wrap" ref={headMenuRef}>
          <button className="icon-btn" onClick={() => setHeadMenu((v) => !v)} aria-label={T('Chat-Menü')}><Icon name="more" /></button>
          {headMenu && (
            <div className="menu right">
              <button onClick={() => { setHeadMenu(false); onPatchChat({ pinned: !chat.pinned }); }}><Icon name="pin" size={18} />{chat.pinned ? T('Nicht mehr anheften') : T('Anheften')}</button>
              {!notes && (isSnoozed(chat)
                ? <button onClick={() => { setHeadMenu(false); void unsnoozeChats([chat], planned).then((cs) => cs.forEach(onChat)).catch((e) => flash(e.message)); }}><Icon name="alarm" size={18} />{T('Wieder einblenden')}</button>
                : <button onClick={() => { setHeadMenu(false); setSnoozeAsk(true); }}><Icon name="alarm" size={18} />{T('Zurückstellen …')}</button>)}
              {!notes && <button onClick={() => { setHeadMenu(false); void api.patchChat(chat.id, { quiet: !chat.quiet }).then(onChat).catch((e) => flash(e.message)); flash(chat.quiet ? T('Lesebestätigungen wieder an') : T('Unsichtbar: keine Lesebestätigungen an diesen Chat')); }}><Icon name="lock" size={18} />{chat.quiet ? T('Unsichtbar lesen: an') : T('Unsichtbar lesen')}</button>}
              <button onClick={() => { setHeadMenu(false); onPatchChat({ muted: !chat.muted }); }}><Icon name={chat.muted ? 'bell' : 'belloff'} size={18} />{chat.muted ? T('Ton an') : T('Stummschalten')}</button>
              {notes ? <>
                <div className="menu-label">{T('Neue Notizen verschwinden nach')}</div>
                <div className="menu-pills">
                  {TTLS.map(([sec, label]) => <button key={sec} className={`pill${ttl === sec ? ' on' : ''}`} onClick={() => { setTtl(sec); void api.setNotes(sec).then((r) => setTtl(r.ttl)).catch(() => {}); }}>{label}</button>)}
                </div>
              </> : <>
              <button onClick={() => { setHeadMenu(false); setContact(true); }}><Icon name="user" size={18} />{chat.kind === 'direct' ? T('Kontaktprofil') : T('Gruppeninfo')}</button>
              {ai?.features.text && <button onClick={() => { setHeadMenu(false); setAiOpen(true); }}><Icon name="sparkle" size={18} />{T('KI in diesem Chat')}</button>}
              </>}
              <button onClick={() => { setHeadMenu(false); setThemeSheet(true); }}><Icon name="palette" size={18} />{T('Aussehen')}</button>
              {!solo && canPopout() && <button onClick={() => { setHeadMenu(false); popout(chat.id); onBack(); }}><Icon name="share" size={18} />{T('In eigenem Fenster öffnen')}</button>}
              {onGallery && <button onClick={() => { setHeadMenu(false); onGallery(); }}><Icon name="gallery" size={18} />{T('Medien, Dateien & Links')}</button>}
              <button onClick={() => { setHeadMenu(false); const on = !chat.archived; if (on) onBack(); undoable(on ? T('Archiviert') : T('Aus dem Archiv geholt'), () => onPatchChat({ archived: on }), { hide: on ? [chat.id] : [] }); }}><Icon name="archive" size={18} />{chat.archived ? T('Aus dem Archiv holen') : T('Archivieren')}</button>
              <a href={`/api/export?chat=${encodeURIComponent(chat.id)}`} download onClick={() => { setHeadMenu(false); flash(T('Export wird erstellt, der Download startet gleich …')); }}><Icon name="download" size={18} />{T('Chat herunterladen')}</a>
              {!notes && <button className="danger" onClick={() => { setHeadMenu(false); onRemove(); }}><Icon name="trash" size={18} />{T('Chat löschen')}</button>}
            </div>
          )}
        </div>
      </header>

      {pin && (
        <button className="pin-bar" onClick={openPin} aria-label={T('Zur angehefteten Nachricht springen')}>
          <Icon name="pin" size={16} />
          <span className="pin-bar-main">
            <b>{pins.length > 1 ? T('Angeheftet {0}/{1}', (pinIdx % pins.length) + 1, pins.length) : T('Angeheftet')}</b>
            <span>{previewOf(pin) || ' '}</span>
          </span>
        </button>
      )}
      </div>
      {missed && ai?.features.text && ai.catchUp !== false && (
        missed.text
          ? <div className="catchup-card"><Icon name="sparkle" size={16} /><span>{missed.text}</span><button className="icon-btn small" onClick={() => setMissed(null)} aria-label={T('Schließen')}><Icon name="close" size={14} /></button></div>
          : <div className="catchup-pill"><button onClick={catchUp} disabled={missed.busy}>{missed.busy ? <span className="spinner" /> : <Icon name="sparkle" size={15} />} {T('Was hab ich verpasst?')} <small>{T('{0} neu', missed.n)}</small></button>
              <button className="icon-btn small" onClick={() => setMissed(null)} aria-label={T('Ausblenden')}><Icon name="close" size={13} /></button></div>
      )}
      {loadingOld && <div className="loading-old floating">{T('Lade ältere Nachrichten …')}</div>}
      <div className={`day-float${dayFloat.on ? ' on' : ''}`} aria-hidden>{dayFloat.text}</div>
      <div className="messages" ref={scroller} onScroll={onScroll} onWheel={() => { anchorNew.current = false; }} onTouchStart={touchStart} onTouchMove={touchMove}>
        <div className="messages-inner" ref={inner}>
        {!messages && <div className="skel-chat" aria-label={T('Lade …')}>{[62, 40, 75, 52, 30, 68].map((w, i) => <i key={i} className={i % 3 === 1 ? 'out' : ''} style={{ width: `${w}%` }} />)}</div>}
        {messages && !messages.length && <div className="loading-old">{T('Noch keine Nachrichten.')}</div>}
        {items.map(({ m, day, showName, album }) => (
          <Fragment key={m.id}>
            {day && <div className="day"><span>{day}</span></div>}
            {firstNew.current && (m.id === firstNew.current || album?.some((a) => a.id === firstNew.current)) && <div className="new-sep" ref={newSep}><span>{T('Neue Nachrichten')}</span></div>}
            <MessageBubble m={m} album={album} group={group} showName={showName} senderAvatar={group && !m.fromMe ? senderAv[m.senderId] ?? null : undefined} replied={m.replyToRemoteId ? byRemote.get(m.replyToRemoteId) ?? null : undefined}
              reminder={reminders.get(m.id)} trLang={tr?.langName ? adjLang(tr.langName) : null}
              onAction={openMenu} onReact={react} onJump={jump} onSwipe={swipe} onReactions={showReactions}
              onSelect={select} selecting={!!sel} selected={!!sel && (album ?? [m]).every((x) => sel.has(x.id))}
              onTranscribe={canTranscribe ? transcribe : undefined} />
          </Fragment>
        ))}
        {pending.map((o) => <PendingBubble key={o.id} o={o} />)}
        <TypingBubble ids={linked.length ? linked.map((c) => c.id) : [chat.id]} />
        </div>
      </div>
      {!atBottom && <button className="to-bottom" onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })}><Icon name="back" className="rot-270" /></button>}

      {aiAnim.mounted && <div className={`ai-backdrop ${aiAnim.closing ? 'out' : ''}`} onClick={() => setAiOpen(false)} />}
      <div className={`chat-dock ${aiAnim.mounted ? 'ai-on' : ''}`} ref={dockRef}>
        {aiAnim.mounted && <div className={`ai-sheet ${aiAnim.closing ? 'out' : ''}`}>
          <AiPanel chat={chat} replyTo={replyTo} onClose={() => setAiOpen(false)} onError={flash} onTranslate={() => setTrSheet(true)}
            onUse={(text) => { setInject({ text, n: Date.now() }); setAiOpen(false); }} />
        </div>}
        {scheduled.length > 0 && (
          <div className="planned-bar">
            <button className="planned-toggle" onClick={() => setShowPlanned((v) => !v)}>
              <Icon name="clock" size={16} /><span>{scheduled.length === 1 ? T('1 geplante Nachricht · {0}', whenLabel(scheduled[0].at)) : T('{0} geplante Nachrichten', scheduled.length)}</span>
              <Icon name="back" size={14} className={showPlanned ? 'rot-90' : 'rot-270'} />
            </button>
            {showPlanned && scheduled.map((p) => (
              <div key={p.id} className={`planned-item ${p.error ? 'err' : ''}`}>
                <span className="planned-text"><b>{p.error ? T('Nicht gesendet') : whenLabel(p.at)}{multi ? ` · ${NETWORKS[netOf.get(p.chatId) ?? 'demo'].name}` : ''}{p.translate ? ' · 🌐' : ''}</b>{p.text}</span>
                <button className="btn small ghost" onClick={() => guard(() => api.planNow(p.id))}>{T('Jetzt senden')}</button>
                <button className="icon-btn small" onClick={() => undoable(T('Geplante Nachricht gelöscht'), () => api.unplan(p.id), { hide: [p.id], onError: flash })} aria-label={T('Löschen')}><Icon name="trash" size={16} /></button>
              </div>
            ))}
          </div>
        )}
        {messages && messages.length > 2 && !aiOpen && <Tip id="chat-gestures"><b>{T('Tipp:')}</b> {T('Blase nach rechts wischen = antworten, nach links = Infos. Doppelt tippen = ❤️. Lange drücken = alle Aktionen.')}</Tip>}
        {!aiOpen && !editing && draftEmpty && ai?.features.text && ai.quickReplies !== false && chat.aiEnabled && (
          <QuickReplies chatId={chat.id} last={messages?.at(-1)} onUse={(t) => setInject({ text: t, n: Date.now() })} />
        )}
        {sel && <SelectBar chat={chat} msgs={(messages ?? []).filter((x) => sel.has(x.id))} canTranslate={!!ai?.features.text}
          onClose={() => setSel(null)} onInfo={flash} onForward={(ms) => setForward(ms)}
          onQuote={(text) => { setSel(null); setReplyTo(null); setEditing(null); setInject({ text, append: true, n: Date.now() }); }} />}
        {!sel && <Composer onEditLast={() => { const m = [...(messages ?? [])].reverse().find((x) => x.fromMe && !x.deleted && x.text && !x.attachments.length && x.status !== 'failed'); if (m) { setEditing(m); setReplyTo(null); } }} onEmpty={setDraftEmpty} chat={sendChat.id === chat.id ? chat : { ...sendChat, translate: chat.translate }} onPickLang={() => setTrSheet(true)} placeholder={multi ? T('Nachricht über {0}', NETWORKS[sendChat.network].name) : undefined} draftId={chat.id} serverDraft={{ text: chat.draft ?? null, ts: chat.draftTs ?? null }} onInfo={flash} onResize={() => { const el = scroller.current; if (el && bottomRef.current) el.scrollTop = el.scrollHeight; }} disabled={!connected} replyTo={replyTo} editing={editing} inject={inject}
          onCancel={() => { setReplyTo(null); setEditing(null); }}
          onSent={() => { setReplyTo(null); setEditing(null); }} onError={flash} />}
      </div>

      {menuAnim.mounted && menuShown && ((menu => createPortal(
        <div className={`overlay ${menuAnim.closing ? 'out' : ''}`} onClick={() => setMenu(null)}>
          <div className="msg-menu" ref={menuBox} style={menuPos(menu)} onClick={(e) => e.stopPropagation()}>
            {menu.m.status === 'failed' && menu.m.fromMe ? (
              // Nicht gesendet: nur das, was hier Sinn ergibt
              <div className="menu-list">
                <div className="menu-note">{T('Nicht gesendet')}{menu.m.error ? `: ${menu.m.error}` : '.'}</div>
                {menu.m.remoteId.startsWith('local-') && <button onClick={() => { const m = menu.m; setMenu(null); guard(() => api.retry(m.id)); }}><Icon name="refresh" size={18} />{T('Erneut senden')}</button>}
                {menu.m.text && <button onClick={() => { navigator.clipboard?.writeText(menu.m.text); setMenu(null); flash(T('Kopiert')); }}><Icon name="copy" size={18} />{T('Text kopieren')}</button>}
                <button className="danger" onClick={() => { const m = menu.m; setMenu(null); undoable(T('Nachricht gelöscht'), () => m.remoteId.startsWith('local-') ? api.discard(m.id) : api.remove(m.id, false), { hide: [m.id], onError: flash }); }}><Icon name="trash" size={18} />{T('Löschen')}</button>
              </div>
            ) : menu.picker ? (
              <EmojiPicker only={allowedCache.get(menu.m.chatId) ?? undefined} onPick={(e) => { react(menu.m, e); setMenu(null); }} />
            ) : (<>
              {allowedCache.get(menu.m.chatId)?.length === 0 ? <div className="menu-note">{T('Reaktionen sind in diesem Chat ausgeschaltet.')}</div> : <div className="quick-reactions">
                {quickFor(allowedCache.get(menu.m.chatId)).map((e) => {
                  const mine = menu.m.reactions.some((r) => r.fromMe && sameEmoji(r.emoji, e));
                  return <button key={e} className={mine ? 'on' : ''} onClick={() => { react(menu.m, mine ? null : e); setMenu(null); }}>{e}</button>;
                })}
                <button className="more" onClick={() => setMenu({ ...menu, picker: true })} title="Weitere"><Icon name="plus" size={18} /></button>
              </div>}
              <div className="menu-list">
                <button onClick={() => { setReplyTo(menu.m); setEditing(null); setMenu(null); }}><Icon name="reply" size={18} />{T('Antworten')}<small className="menu-hint">{T('oder nach rechts wischen')}</small></button>
                {menu.m.text && <button onClick={() => { navigator.clipboard?.writeText(menu.m.text); setMenu(null); flash(T('Kopiert')); }}><Icon name="copy" size={18} />{T('Text kopieren')}</button>}
                {!menu.m.deleted && (menu.m.text || menu.m.attachments.length > 0) && <button onClick={() => { setForward([menu.m]); setMenu(null); }}><Icon name="forward" size={18} />{T('Weiterleiten')}</button>}
                {menu.m.attachments.map((a, i) => standalone || !['image', 'sticker', 'video'].includes(a.kind)
                  // Als Home-Bildschirm-App führt ein Download-Link auf eine Seite ohne Rückweg: in der eigenen Vorschau öffnen
                  ? <button key={i} onClick={() => { const m = menu.m; setMenu(null); openFile(m, i); }}><Icon name="share" size={18} />{a.kind === 'file' ? T('Öffnen / Teilen') : T('Teilen / Sichern')}{menu.m.attachments.length > 1 ? ` (${a.name})` : ''}</button>
                  : <a key={i} href={attachmentUrl(menu.m, i, true)} download={a.name} onClick={() => setMenu(null)}><Icon name="download" size={18} />{a.kind === 'image' ? T('Bild speichern') : T('Herunterladen')}</a>
                )}
                {menu.m.fromMe && menu.m.text && !menu.m.attachments.length && <button onClick={() => { setEditing(menu.m); setReplyTo(null); setMenu(null); }}><Icon name="edit" size={18} />{T('Bearbeiten')}</button>}
                {!menu.m.deleted && <button onClick={() => { const m = menu.m; setMenu(null); guard(async () => { await api.mark(m.id, { starred: !m.starred }); flash(m.starred ? T('Nicht mehr gemerkt') : T('Gemerkt')); }); }}><Icon name="star" size={18} />{menu.m.starred ? T('Nicht mehr merken') : T('Merken')}</button>}
                <button className="danger" onClick={() => { const m = menu.m; setMenu(null); undoable(T('Nachricht gelöscht'), () => api.remove(m.id, false), { hide: [m.id], onError: flash }); }}><Icon name="trash" size={18} />{T('Für mich löschen')}</button>
                {!menu.more && <button className="menu-more" onClick={() => setMenu({ ...menu, more: true })}><Icon name="more" size={18} />{T('Mehr …')}</button>}
                {menu.more && <>
                {!menu.m.deleted && <button onClick={() => { const m = menu.m; setMenu(null); guard(async () => { await api.mark(m.id, { pinned: !m.pinnedAt }); if (!m.pinnedAt) setPinIdx(0); flash(m.pinnedAt ? T('Nicht mehr angeheftet') : T('Oben angeheftet')); }); }}><Icon name="pin" size={18} />{menu.m.pinnedAt ? T('Nicht mehr anheften') : T('Anheften')}</button>}
                {reminders.has(menu.m.id)
                  ? <button onClick={() => { const m = menu.m; setMenu(null); const p = mine.find((x) => x.kind === 'remind' && x.messageId === m.id); if (p) undoable(T('Erinnerung gelöscht'), () => api.unplan(p.id), { onError: flash }); }}><Icon name="alarm" size={18} />{T('Erinnerung löschen')}</button>
                  : <button onClick={() => { setRemindFor(menu.m); setMenu(null); }}><Icon name="alarm" size={18} />{T('Erinnern …')}</button>}
                {!menu.m.deleted && <button onClick={() => { const m = menu.m; setMenu(null); selAnchor.current = m.id; setSel(new Set([m.id])); }}><Icon name="select" size={18} />{T('Auswählen')}<small className="menu-hint">{T('oder Shift-/⌘-Klick')}</small></button>}
                <button onClick={() => { setInfoFor(menu.m); setMenu(null); }}><Icon name="info" size={18} />{T('Infos')}<small className="menu-hint">{T('oder Blase nach links wischen')}</small></button>
                {!menu.m.deleted && menu.m.attachments.flatMap((a, i) => targetsFor(storage, a).map((t) => (
                  <button key={`${t}${i}`} onClick={() => { const m = menu.m; setMenu(null); if (t === 'nextcloud') { openSaveAs(m, i); return; } flash(T('Wird gespeichert …')); saveAttachment(m, i, t).then(flash, (e: any) => flash(e.message ?? T('Fehler'))); }}>
                    <Icon name={t === 'nextcloud' ? 'folder' : 'cloud'} size={18} />{t === 'nextcloud' ? T('In Nextcloud speichern …') : TARGET_LABEL[t]}{menu.m.attachments.length > 1 ? ` (${a.name})` : ''}</button>
                )))}
                {ai?.features.text && !menu.m.deleted && (menu.m.text || menu.m.transcript) && <div className="menu-label"><Icon name="sparkle" size={13} /> {T('KI')}</div>}
                {ai?.features.text && !menu.m.deleted && !menu.m.translation && (menu.m.text || menu.m.transcript) && <button onClick={() => { const m = menu.m; setMenu(null); flash(T('Wird übersetzt …')); api.ai.translateOne(m.id).then((r) => { if (r.already) flash(T('Die Nachricht ist schon Deutsch.')); }).catch((e: any) => flash(e.message ?? T('Fehler'))); }}><Icon name="globe" size={18} />{T('Übersetzen')}</button>}
                {ai?.features.text && !menu.m.deleted && (menu.m.text || menu.m.transcript) && <button onClick={() => { setOrganizeFor(menu.m); setMenu(null); }}><Icon name="sparkle" size={18} />{T('Termin, Aufgabe, Einkauf …')}</button>}
                {menu.m.fromMe && <button className="danger" onClick={() => { const m = menu.m; setMenu(null); undoable(T('Für alle gelöscht'), () => api.remove(m.id, true), { hide: [m.id], onError: flash }); }}><Icon name="trash" size={18} />{T('Für alle löschen')}</button>}
                </>}
              </div>
            </>)}
          </div>
        </div>, document.body
      ))(menu ?? menuShown))}
      {snoozeAsk && <WhenPicker title={T('Zurückstellen')} confirm={T('Zurückstellen')} hint={T('Der Chat verschwindet aus der Liste und taucht zur gewählten Zeit oben wieder auf. Du bekommst dann eine Mitteilung.')}
        onClose={() => setSnoozeAsk(false)}
        onPick={(at) => { setSnoozeAsk(false); onBack(); void snoozeChats([chat], at).then((cs) => cs.forEach(onChat)).catch((e) => flash(e.message)); }} />}
      {remindFor && <WhenPicker title={T('Erinnern')} confirm={T('Erinnern')} hint={T('Chorus erinnert dich an diese Nachricht, auch wenn die App geschlossen ist.')}
        onClose={() => setRemindFor(null)}
        onPick={(at) => { const m = remindFor; setRemindFor(null); guard(async () => { await api.plan({ kind: 'remind', chatId: m.chatId, at, messageId: m.id, text: previewOf(m).slice(0, 200) }); flash(T('Erinnerung {0}', whenLabel(at))); }); }} />}
      {organizeFor && <OrganizeSheet m={organizeFor} chatTitle={chat.title} onClose={() => setOrganizeFor(null)} onInfo={flash} />}
      {reactFor && messages && <ReactionSheet msgs={messages.filter((x) => reactFor.includes(x.id))} group={group} peer={chat.peer?.name ?? chat.title} peerAvatar={chat.avatar ?? null} avatars={senderAv} onReact={react} onClose={() => setReactFor(null)} />}
      {infoFor && <MessageInfo m={messages?.find((x) => x.id === infoFor.id) ?? infoFor} group={group} network={chat.network} avatars={senderAv} onClose={() => setInfoFor(null)} />}
      {forward && <ForwardSheet messages={forward} onClose={() => setForward(null)} onDone={(t) => { setForward(null); setSel(null); flash(t); }} />}
      {toast && <div className="toast">{toast}</div>}
      {themeSheet && <ChatThemeSheet chat={chat} onClose={() => setThemeSheet(false)} />}
      {trSheet && <TranslateSheet chat={chat} onChat={onChat} onClose={() => setTrSheet(false)} onError={flash} />}
      {contact && <ContactSheet chat={chat} account={account} onClose={() => setContact(false)} onChat={onChat} />}
    </div>
  );
}

/** Chat in eigenem Fenster (nur mit Maus/Trackpad sinnvoll: Computer, iPad mit Stage Manager) */
const canPopout = () => typeof matchMedia !== 'undefined' && matchMedia('(hover: hover) and (pointer: fine)').matches && window.innerWidth >= 740;
function popout(id: string) {
  const w = window.open(`/?solo=1#chat=${encodeURIComponent(id)}`, `chorus-${id}`, 'popup,width=460,height=780');
  w?.focus();
}

/** Leiste bei Mehrfachauswahl: ersetzt die Eingabe, bis die Auswahl endet (Esc, ✕ oder Aktion) */
function SelectBar({ chat, msgs, canTranslate, onClose, onInfo, onForward, onQuote }: {
  chat: Chat; msgs: Message[]; canTranslate: boolean; onClose: () => void; onInfo: (t: string) => void; onForward: (ms: Message[]) => void; onQuote: (text: string) => void;
}) {
  const list = [...msgs].sort((a, b) => a.ts - b.ts);
  const n = list.length;
  const who = (m: Message) => (m.fromMe ? T('Du') : m.senderName || chat.peer?.name || chat.title);
  const asText = () => list.map((m) => `[${new Date(m.ts).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })}] ${who(m)}: ${previewOf(m)}`).join('\n');
  const quote = () => list.map((m) => `> ${who(m)}: ${previewOf(m).replace(/\n/g, '\n> ')}`).join('\n') + '\n';
  const live = list.filter((m) => !m.deleted);
  const run = (label: string, fn: () => Promise<unknown>) => { onClose(); onInfo(label); fn().catch((e: any) => onInfo(e?.message ?? T('Fehler'))); };
  return (
    <div className="msel-bar" role="toolbar" aria-label={T('Auswahl')}>
      <button className="msel-close" onClick={onClose} aria-label={T('Auswahl beenden')} title={T('Auswahl beenden (Esc)')}><Icon name="close" size={18} /><b>{n === 1 ? T('1 ausgewählt') : T('{0} ausgewählt', n)}</b></button>
      <span className="msel-acts">
        <button disabled={!n} onClick={() => { navigator.clipboard?.writeText(asText()); onClose(); onInfo(T('Kopiert')); }}><Icon name="copy" size={18} /><span>{T('Kopieren')}</span></button>
        <button disabled={!n} onClick={() => onQuote(quote())}><Icon name="reply" size={18} /><span>{T('Zitieren')}</span></button>
        <button disabled={!live.length} onClick={() => onForward(live)}><Icon name="forward" size={18} /><span>{T('Weiterleiten')}</span></button>
        <button disabled={!live.length} onClick={() => run(T('Gemerkt'), () => Promise.all(live.filter((m) => !m.starred).map((m) => api.mark(m.id, { starred: true }))))}><Icon name="star" size={18} /><span>{T('Merken')}</span></button>
        {canTranslate && <button disabled={!live.some((m) => (m.text || m.transcript) && !m.translation)} onClick={() => run(T('Wird übersetzt …'), () => Promise.all(live.filter((m) => (m.text || m.transcript) && !m.translation).map((m) => api.ai.translateOne(m.id))))}><Icon name="globe" size={18} /><span>{T('Übersetzen')}</span></button>}
        <button className="danger" disabled={!n} onClick={() => { const ids = list.map((m) => m.id); onClose(); undoable(n === 1 ? T('Nachricht gelöscht') : T('{0} Nachrichten gelöscht', n), () => Promise.all(list.map((m) => m.remoteId.startsWith('local-') ? api.discard(m.id) : api.remove(m.id, false))), { hide: ids, onError: onInfo }); }}><Icon name="trash" size={18} /><span>{T('Löschen')}</span></button>
      </span>
    </div>
  );
}

function menuPos(m: { x: number; y: number; picker?: boolean }): React.CSSProperties {
  if (window.innerWidth < 640) return { left: 8, right: 8, bottom: 8, position: 'fixed' };
  const w = m.picker ? 340 : 300, h = m.picker ? 360 : 330;
  return { position: 'fixed', left: Math.max(8, Math.min(m.x, window.innerWidth - w - 8)), top: Math.max(8, Math.min(m.y, window.innerHeight - h - 8)) };
}

export { previewOf };

/** Fenster der gezeichneten Nachrichten: anfangs so viele, beim Hochscrollen je so viele mehr */
const WINDOW = 90;
const WINDOW_STEP = 60;

/** Ab so vielen Ungelesenen bietet der Chat „Was hab ich verpasst?“ an */
const CATCHUP_MIN = 8;

/** Gemerkte Vorschläge je Chat und letzter Nachricht (der Server merkt sie sich ebenfalls) */
const quickSeen = new Map<string, string[]>();
const quickDismissed = new Set<string>();
const QUICK_MAX_AGE = 3 * 24 * 3600_000;

/** chatId → erlaubte Reaktionen (null = alle) */
const allowedCache = new Map<string, string[] | null>();
/** Schnellreaktionen: nur erlaubte, bei Bedarf mit den ersten erlaubten aufgefüllt */
function quickFor(allowed: string[] | null | undefined): string[] {
  if (!allowed) return QUICK_REACTIONS;
  const q = QUICK_REACTIONS.filter((e) => allowed.some((a) => sameEmoji(a, e)));
  for (const a of allowed) { if (q.length >= QUICK_REACTIONS.length) break; if (!q.some((e) => sameEmoji(e, a))) q.push(showEmoji(a)); }
  return q;
}

/** KI-Antwortvorschläge über dem Eingabefeld: drei kurze Antworten auf die neueste eingehende Nachricht.
 *  Geladen wird nur, wenn die letzte Nachricht vom Gegenüber kommt und frisch ist, kurz verzögert (mehrere Nachrichten am Stück = eine Anfrage). */
function QuickReplies({ chatId, last, onUse }: { chatId: string; last?: Message; onUse: (t: string) => void }) {
  const want = !!last && !last.fromMe && !last.deleted && Date.now() - last.ts < QUICK_MAX_AGE;
  const key = want ? `${chatId}|${last!.id}` : '';
  const [list, setList] = useState<string[]>(() => quickSeen.get(key) ?? []);
  const [, force] = useState(0);
  useEffect(() => {
    if (!key || quickDismissed.has(key)) { setList([]); return; }
    const seen = quickSeen.get(key);
    if (seen) { setList(seen); return; }
    setList([]);
    let alive = true;
    const t = window.setTimeout(() => {
      api.ai.quick(chatId).then((r) => {
        const s = r.suggestions.slice(0, 3);
        quickSeen.set(key, s);
        if (quickSeen.size > 100) quickSeen.delete(quickSeen.keys().next().value!);
        if (alive) setList(s);
      }).catch(() => {}); // still: Vorschläge sind ein Extra
    }, 1500);
    return () => { alive = false; clearTimeout(t); };
  }, [key, chatId]);
  if (!key || !list.length || quickDismissed.has(key)) return null;
  const done = () => { quickDismissed.add(key); force((n) => n + 1); };
  return (
    <div className="quick-replies" role="group" aria-label={T('Antwortvorschläge')}>
      {list.map((s, i) => <button key={i} className="quick-chip" onClick={() => { onUse(s.trim()); done(); }} title={T('Ins Eingabefeld übernehmen')}>{s}</button>)}
      <button className="icon-btn small quick-x" onClick={done} aria-label={T('Vorschläge ausblenden')}><Icon name="close" size={14} /></button>
    </div>
  );
}

/** Datei, die gerade gesendet wird: erscheint sofort, mit Fortschritt */
function PendingBubble({ o }: { o: Outgoing }) {
  const label = o.phase === 'offline' ? T('Wartet auf Verbindung …') : o.phase === 'error' ? T('Nicht gesendet') : o.phase === 'work' || o.kind === 'voice' ? (o.kind === 'video' ? T('Wird verarbeitet …') : T('Wird gesendet …')) : T('Wird hochgeladen … {0} %', Math.round(o.progress * 100));
  const ring = o.phase === 'upload' ? o.progress : null;
  if (o.phase === 'offline' && o.kind === 'text') return (
    <div className="msg out pending offline"><div className="bubble"><div className="text">{o.text}</div><span className="meta pending-meta"><Icon name="clock" size={12} /> {label}</span></div></div>
  );
  return (
    <div className="msg out pending">
      <div className={`bubble ${o.url && !o.caption ? "media-only" : ""} ${o.caption && o.url ? "has-media" : ""}`}>
        {o.kind === 'text' ? (
          <div className="text">{o.text}</div>
        ) : o.kind === 'voice' ? (
          <div className="pending-file pending-voice"><span className="pending-ring small">{o.phase === 'error' ? <Icon name="close" size={16} /> : <Ring p={ring} />}</span><Icon name="mic" size={18} /><span className="pending-name">{Math.floor((o.duration ?? 0) / 60)}:{String((o.duration ?? 0) % 60).padStart(2, '0')}</span></div>
        ) : o.url ? (
          <div className="pending-media">
            {o.kind === 'video' ? <video src={`${o.url}#t=0.1`} muted playsInline preload="metadata" /> : <img src={o.url} alt="" />}
            <span className="pending-ring">{o.phase === 'error' ? <Icon name="close" size={22} /> : <Ring p={ring} />}</span>
          </div>
        ) : (
          <div className="pending-file"><span className="pending-ring small">{o.phase === 'error' ? <Icon name="close" size={16} /> : <Ring p={ring} />}</span><span className="pending-name">{o.name}</span></div>
        )}
        {o.caption && <div className="text">{o.caption}</div>}
        <span className="meta pending-meta">{label}</span>
        {o.phase === 'error' && <button className="pending-x" onClick={() => outbox.remove(o.id)}>{T('Ausblenden')}</button>}
      </div>
    </div>
  );
}

function Ring({ p }: { p: number | null }) {
  const r = 15, c = 2 * Math.PI * r;
  return (
    <svg viewBox="0 0 36 36" className={p == null ? 'spin' : ''}>
      <circle cx="18" cy="18" r={r} fill="none" stroke="currentColor" strokeOpacity=".25" strokeWidth="3" />
      <circle cx="18" cy="18" r={r} fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"
        strokeDasharray={c} strokeDashoffset={p == null ? c * 0.7 : c * (1 - Math.max(0.03, p))} transform="rotate(-90 18 18)" style={{ transition: 'stroke-dashoffset .2s linear' }} />
    </svg>
  );
}

/** Jemand tippt: Sprechblase mit drei Punkten unten im Chat */
function TypingBubble({ ids }: { ids: string[] }) {
  const on = useTypingAny(ids);
  if (!on) return null;
  return <div className="msg in typing-msg" aria-label={T('schreibt …')}><div className="bubble typing-dots"><i /><i /><i /></div></div>;
}
