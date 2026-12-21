import { haptic } from '../haptics';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, serverText, type Account, type Chat, type Message, type Network, type SearchFilter } from '../api';
import type { Filter } from '../App';
import { NETWORKS, dayLabel, listTime } from '../util';
import { notice, undoable } from '../undo';
import { Avatar } from './Rail';
import { Icon } from './Icon';
import { StatusIcon } from './Message';
import { T } from '../i18n';
import { useTyping } from '../effects';
import { Tip } from './Tip';
import { BirthdayCard, greeting } from './Birthdays';
import { WhenPicker, whenLabel } from './WhenPicker';
import { isSnoozed, snoozeChats, unsnoozeChats } from '../snooze';
import { usePlanned } from '../plannedState';
import { handoffFiles } from '../handoff';
import { previewOf } from './Message';

export function ChatList({ chats, accounts, filter, setFilter, active, onOpen, onAdd, onSettings, onNew, online, problems, onFixAccount, onChats, onRemove, onOpenMessage, onMine, loading, me, onHome, home }: {
  onOpenMessage: (m: Message) => void; onMine: () => void; loading?: boolean;
  /** Eigenes Profil: Bild oben links öffnet die Einstellungen (große Bildschirme, am Handy über die Tableiste) */
  me?: { name: string; avatar?: string | null } | null; onHome: () => void; home: boolean;
  chats: Chat[]; accounts: Account[]; filter: Filter; setFilter: (f: Filter) => void; active: string | null;
  onOpen: (id: string) => void; onAdd: () => void; onSettings: () => void; onNew: () => void; online: boolean; problems: Account[];
  onFixAccount: () => void; previewOf: (m: Message) => string; onChats: (cs: Chat[]) => void; onRemove: (ids: string[]) => void;
}) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<Set<string> | null>(null);
  const [toast, setToast] = useState('');
  // Filterleiste ein-/ausblenden (Standard: aus), Zustand bleibt gespeichert
  const [showFilters, setShowFilters] = useState(() => localStorage.getItem('inbox:showFilters') === '1');
  const toggleFilters = () => setShowFilters((v) => { localStorage.setItem('inbox:showFilters', v ? '0' : '1'); return !v; });
  const filterActive = filter.unread || filter.nets.length > 0;
  const nets = [...new Set(accounts.map((a) => a.network))];
  const archivedCount = useMemo(() => chats.filter((c) => c.archived && c.lastTs > 0).length, [chats]);
  const snoozedCount = useMemo(() => chats.filter((c) => isSnoozed(c)).length, [chats]);
  const planned = usePlanned();
  const [snoozeFor, setSnoozeFor] = useState<string[] | null>(null);

  // Zusammengeführte Kontakte: nur eine Zeile pro Person (der zuletzt aktive Chat), Ungelesene zusammengezählt
  const groups = useMemo(() => {
    const g = new Map<string, Chat[]>();
    for (const c of chats) if (c.link) g.set(c.link, [...(g.get(c.link) ?? []), c]);
    return g;
  }, [chats]);
  // E-Mail: ein Kontakt pro Absender, darin die einzelnen Betreffe
  const [sender, setSender] = useState<string | null>(null);
  const mailKey = (c: Chat) => (c.peer ? `${c.accountId}|${c.peer.id}` : null);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    const seen = new Set<string>();
    if (sender && !s) return chats.filter((c) => mailKey(c) === sender && (c.lastTs > 0 || c.id === active));
    const list = chats.filter((c) =>
      (c.lastTs > 0 || c.id === active || !!s) &&
      (s ? true : filter.snoozed ? isSnoozed(c) : filter.archived ? !!c.archived : !c.archived && !isSnoozed(c)) &&
      (!filter.unread || c.unread > 0) &&
      (!filter.nets.length || filter.nets.includes(c.network)) &&
      (!s || c.title.toLowerCase().includes(s) || (c.peer?.name ?? '').toLowerCase().includes(s) || (c.peer?.id ?? '').includes(s) || (c.netTitle ?? '').toLowerCase().includes(s) || c.lastText.toLowerCase().includes(s)))
      .filter((c) => { if (!c.link || (groups.get(c.link)?.length ?? 0) < 2) return true; if (seen.has(c.link)) return false; seen.add(c.link); return true; })
      .map((c) => {
        const g = c.link ? groups.get(c.link) : undefined;
        return g && g.length > 1 ? { ...c, unread: g.reduce((n, x) => n + x.unread, 0), linkedNets: [...new Set(g.map((x) => x.network))] } : c;
      });
    if (s) return list;
    // Mehrere Betreffe eines Absenders: eine Zeile mit dem Namen, Vorschau = neuester Betreff
    const mail = new Map<string, Chat[]>();
    for (const c of list) { const k = mailKey(c); if (k) mail.set(k, [...(mail.get(k) ?? []), c]); }
    const done = new Set<string>();
    return list.flatMap((c): (Chat & { mailGroup?: string; groupIds?: string[] })[] => {
      const k = mailKey(c);
      if (!k) return [c];
      if (done.has(k)) return [];
      done.add(k);
      const g = mail.get(k)!;
      return [{ ...c, title: c.peer!.name, lastText: `${c.title}: ${c.lastText}`, unread: g.reduce((n, x) => n + x.unread, 0), mailGroup: g.length > 1 ? k : undefined, groupIds: g.map((x) => x.id) }];
    });
  }, [chats, filter, q, active, groups, sender]); // eslint-disable-line react-hooks/exhaustive-deps
  const senderName = sender ? chats.find((c) => mailKey(c) === sender)?.peer?.name ?? '' : '';
  useEffect(() => { if (sender && !shown.length && !q) setSender(null); }, [sender, shown.length, q]);

  // Nachrichten durchsuchen (ab 2 Zeichen oder mit Filter) und KI-Suche
  const [hits, setHits] = useState<Message[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [sf, setSf] = useState<{ net?: Network; days?: number; from?: 'me' | 'them'; kind?: SearchFilter['kind']; chat?: string }>({});
  const sfOn = !!(sf.net || sf.days || sf.from || sf.kind || sf.chat);
  const [aiRes, setAiRes] = useState<{ q: string; answer: string; messages: Message[]; scope: string } | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const byId = useMemo(() => new Map(chats.map((c) => [c.id, c])), [chats]);
  useEffect(() => {
    const s = q.trim();
    if (s.length < 2 && !(sfOn && !s)) { setHits([]); return; }
    const f: SearchFilter = { net: sf.net, from: sf.from, kind: sf.kind, after: sf.days ? Date.now() - sf.days * 86400_000 : undefined };
    const ids = sf.chat ? (() => { const c = chats.find((x) => x.id === sf.chat); return c?.link ? chats.filter((x) => x.link === c.link).map((x) => x.id) : [sf.chat!]; })() : undefined;
    const t = setTimeout(() => api.search(s, ids, f).then(setHits).catch(() => setHits([])), 250);
    return () => clearTimeout(t);
  }, [q, sf]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (aiRes && aiRes.q !== q.trim()) setAiRes(null); }, [q]); // eslint-disable-line react-hooks/exhaustive-deps
  const askAi = async () => {
    const s = q.trim(); if (s.length < 3 || aiBusy) return;
    setAiBusy(true);
    try { const r = await api.aiSearch(s); setAiRes({ q: s, ...r }); }
    catch (e: any) { setAiRes({ q: s, answer: e.message ?? T('Fehler'), messages: [], scope: '' }); }
    finally { setAiBusy(false); }
  };

  const flash = (t: string) => { setToast(t); setTimeout(() => setToast(''), 2200); };
  const toggleNet = (n: Network) => setFilter({ ...filter, nets: filter.nets.includes(n) ? filter.nets.filter((x) => x !== n) : [...filter.nets, n] });

  // Aktionen für eine oder mehrere Chats
  const act = async (ids: string[], what: 'read' | 'unread' | 'archive' | 'unarchive' | 'mute' | 'unmute' | 'pin' | 'unpin' | 'delete'): Promise<boolean | void> => {
    // Löschen und Archivieren: sofort weg, unten „Rückgängig“ (undo.ts). Keine Rückfragen mehr.
    if (what === 'delete') { setSel(null); onRemove(ids); return true; }
    if (what === 'archive' || what === 'unarchive') {
      const on = what === 'archive';
      undoable(on ? (ids.length > 1 ? T('{0} Chats archiviert', ids.length) : T('Archiviert')) : (ids.length > 1 ? T('{0} Chats zurückgeholt', ids.length) : T('Aus dem Archiv geholt')), async () => {
        const out: Chat[] = []; let err = '';
        await Promise.all(ids.map((id) => api.patchChat(id, { archived: on }).then((c) => { out.push(c); }, (e: any) => { err = e?.message ?? T('Fehler'); })));
        onChats(out);
        if (err) notice(err);
      }, { hide: ids });
      return true;
    }
    const out: Chat[] = [];
    let err = '';
    await Promise.all(ids.map(async (id) => {
      try {
        if (what === 'read') { await api.markRead(id); const c = chats.find((x) => x.id === id); if (c) out.push({ ...c, unread: 0 }); }
        else if (what === 'unread') out.push(await api.markUnread(id));
        else out.push(await api.patchChat(id, what === 'mute' || what === 'unmute' ? { muted: what === 'mute' } : { pinned: what === 'pin' }));
      } catch (e: any) { err = e?.message ?? T('Fehler'); }
    }));
    onChats(out);
    if (err) { flash(err); return; }
  };

  // Ausgewählte Absender-Zeilen stehen für alle ihre Betreffe
  const rowInfo = new Map(shown.map((c) => [c.id, c as Chat & { mailGroup?: string; groupIds?: string[] }]));
  const selIds = sel ? [...new Set([...sel].flatMap((id) => rowInfo.get(id)?.groupIds ?? [id]))] : [];
  const selChats = chats.filter((c) => selIds.includes(c.id));
  const senderIds = sender && !q ? shown.map((c) => c.id) : [];
  const allSel = !!sel && shown.length > 0 && shown.every((c) => sel.has(c.id));
  const toggleSel = (id: string) => setSel((s) => { const n = new Set(s ?? []); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const done = () => setSel(null);
  // Feste Funktionen für die Zeilen: so wird nur die Zeile neu gezeichnet, in der sich etwas ändert
  const live = useRef({ act, sel, onOpen, rowInfo });
  live.current = { act, sel, onOpen, rowInfo };
  // Absender-Zeile: Aktionen gelten für alle Betreffe
  const rowAct = useCallback((id: string, what: 'read' | 'unread' | 'archive' | 'unarchive' | 'delete') => live.current.act(live.current.rowInfo.get(id)?.groupIds ?? [id], what), []);
  const rowClick = useCallback((id: string) => {
    const g = live.current.rowInfo.get(id)?.mailGroup;
    if (live.current.sel) toggleSel(id); else if (g) setSender(g); else live.current.onOpen(id);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const rowLong = useCallback((id: string) => { if (!live.current.sel) setSel(new Set([id])); }, []);
  // Dateien auf einen Chat gezogen: Chat öffnen, Dateien liegen dann schon in der Eingabe
  const rowFiles = useCallback((id: string, files: File[]) => { setPeek(null); handoffFiles(id, files); live.current.onOpen(id); }, []);
  // Maus über einem Chat (Computer, iPad mit Maus): nach kurzem Verweilen die letzten Nachrichten daneben zeigen
  const [peek, setPeek] = useState<{ id: string; top: number; left: number } | null>(null);
  const peekTimer = useRef(0);
  const rowPeek = useCallback((id: string | null, el?: HTMLElement) => {
    clearTimeout(peekTimer.current);
    if (!id || !el || live.current.sel || !matchMedia('(hover: hover) and (min-width: 740px)').matches) { setPeek(null); return; }
    peekTimer.current = window.setTimeout(() => {
      const r = el.getBoundingClientRect();
      setPeek({ id, top: Math.max(8, Math.min(r.top, window.innerHeight - 372)), left: r.right + 10 });
    }, 650);
  }, []);
  useEffect(() => () => clearTimeout(peekTimer.current), []);

  const listRef = useRef<HTMLUListElement>(null);

  // Wie bei Signal: Suche scrollt mit weg und blendet dabei aus, der Kopf bleibt stehen und
  // die Liste läuft milchig unter ihm durch. Nur opacity/transform per Scroll, kein Re-Render.
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const apply = () => {
      raf = 0;
      const y = Math.max(0, el.scrollTop);
      const s = searchRef.current;
      if (s) {
        const h = s.offsetHeight || 40;
        const k = Math.min(1, y / h);
        s.style.opacity = k ? String(Math.max(0, 1 - k * 1.4)) : '';
        s.style.transform = k ? `scale(${1 - k * 0.08})` : '';
      }
      el.classList.toggle('scrolled', y > 2);
    };
    const on = () => { if (!raf) raf = requestAnimationFrame(apply); };
    el.addEventListener('scroll', on, { passive: true });
    apply();
    return () => { el.removeEventListener('scroll', on); if (raf) cancelAnimationFrame(raf); };
  }, []);

  // „Neue Nachricht“ zeigt Text, solange er in den Listenkopf passt; sonst nur das Symbol.
  const headRef = useRef<HTMLElement>(null);
  const [newCompact, setNewCompact] = useState(false);
  const labelW = useRef(0);
  useLayoutEffect(() => {
    const h = headRef.current;
    const row = h?.querySelector<HTMLElement>(':scope > .row');
    if (!h || !row) return;
    const check = () => {
      const label = row.querySelector<HTMLElement>('.new-btn-label');
      if (!label) return;
      const cs = getComputedStyle(h);
      let used = row.scrollWidth;
      for (const el of Array.from(h.children) as HTMLElement[]) if (el !== row) used += el.offsetWidth;
      const free = h.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - used;
      setNewCompact((c) => {
        if (!c) { if (label.offsetWidth) labelW.current = label.offsetWidth; return free < 8; }
        // Etwas Luft (Abstand + Rundung), sonst kippt es bei fetter Überschrift endlos hin und her
        return free - labelW.current - 24 < 8;
      });
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(h); ro.observe(row);
    return () => ro.disconnect();
  });

  // Ungelesene je Messenger an den Filtern (früher an der linken Leiste)
  const netUnread = (n: Network) => chats.reduce((k, c) => k + (c.network === n && !c.muted && !c.archived ? c.unread : 0), 0);
  return (
    <section className="pane-list">
      <div className="list-scroll" ref={scrollRef}>
      {sel ? (
        <header className="list-head select-head">
          <button className="icon-btn" onClick={done} aria-label={T('Fertig')}><Icon name="close" /></button>
          <h1>{sel.size ? T('{0} ausgewählt', sel.size) : T('Auswählen')}</h1>
          <button className="btn small ghost" onClick={() => setSel(allSel ? new Set() : new Set(shown.map((c) => c.id)))}>{allSel ? T('Keine') : T('Alle')}</button>
        </header>
      ) : (
        <header className="list-head" ref={headRef}>
          {sender && !q ? (
            <><button className="icon-btn" onClick={() => setSender(null)} aria-label={T('Zurück')}><Icon name="back" /></button><h1 className="sender-head">{senderName}<small>{shown.length} {T('Betreffe')}</small></h1>
              <button className="icon-btn" onClick={() => void act(senderIds, 'archive')} title={T('Alle archivieren')} aria-label={T('Alle archivieren')}><Icon name="archive" /></button>
              <button className="icon-btn" onClick={() => void act(senderIds, 'delete')} title={T('Alle löschen')} aria-label={T('Alle löschen')}><Icon name="trash" /></button></>
          ) : filter.snoozed ? (
            <><button className="icon-btn" onClick={() => setFilter({ ...filter, snoozed: false })} aria-label={T('Zurück')}><Icon name="back" /></button><h1>{T('Zurückgestellt')}</h1></>
          ) : filter.archived ? (
            <><button className="icon-btn" onClick={() => setFilter({ ...filter, archived: false })} aria-label={T('Zurück')}><Icon name="back" /></button><h1>{T('Archiv')}</h1></>
          ) : <>
            {me && <button className="me-btn desk-only" onClick={onSettings} title={T('Einstellungen')} aria-label={T('Einstellungen')}><Avatar name={me.name} src={me.avatar} size={34} /></button>}
            <h1>{T('Chats')}</h1>
          </>}
          {!(sender && !q) && <div className="row">
            {!home && <button className="icon-btn desk-only" onClick={onHome} title={T('Heute (Esc)')} aria-label={T('Heute')}><Icon name="home" /></button>}
            <button className="icon-btn desk-only" onClick={onMine} title={T('Meins: Gemerktes, Erinnerungen, Geplantes, Notizen, Medien')} aria-label={T('Meins')}><Icon name="star" /></button>
            <button className={`icon-btn ${filterActive ? 'on' : ''} ${filterActive && !showFilters ? 'badge' : ''}`} onClick={toggleFilters} title={showFilters ? T('Filter ausblenden') : T('Filter einblenden')} aria-label="Filter" aria-pressed={showFilters}><Icon name="filter" /></button>
            <button className="icon-btn" onClick={() => setSel(new Set())} title={T('Auswählen')} aria-label={T('Auswählen')}><Icon name="select" /></button>
            {!filter.archived && !filter.snoozed && snoozedCount > 0 && <button className="icon-btn" onClick={() => setFilter({ ...filter, snoozed: true })} title={T('Zurückgestellt ({0})', snoozedCount)} aria-label={T('Zurückgestellt')}><Icon name="alarm" /></button>}
            {!filter.archived && archivedCount > 0 && <button className="icon-btn" onClick={() => setFilter({ ...filter, archived: true })} title={T('Archiv ({0})', archivedCount)} aria-label={T('Archiv')}><Icon name="archive" /></button>}
            <button className={`btn small primary new-btn ${newCompact ? 'compact' : ''}`} onClick={onNew} title={T('Neue Nachricht')} aria-label={T('Neue Nachricht')}><Icon name="edit" size={16} /><span className="new-btn-label">{T('Neue Nachricht')}</span></button>
          </div>}
        </header>
      )}
      <div className="search" ref={searchRef}>
        <Icon name="search" size={18} />
        <input placeholder={T('Suchen')} value={q} onChange={(e) => setQ(e.target.value)} onFocus={() => setSearchOpen(true)} />
        {(q || searchOpen) && <button className="icon-btn small" onClick={() => { setQ(''); setSf({}); setSearchOpen(false); }} aria-label={T('Suche schließen')}><Icon name="close" size={16} /></button>}
      </div>
      {(searchOpen || q || sfOn) && <div className="search-filters" role="toolbar" aria-label={T('Suchfilter')}>
        <select className={`pill${sf.kind ? ' on' : ''}`} value={sf.kind ?? ''} onChange={(e) => setSf({ ...sf, kind: (e.target.value || undefined) as SearchFilter['kind'] })} aria-label={T('Art')}>
          <option value="">{T('Alles')}</option><option value="media">{T('Fotos & Videos')}</option><option value="files">{T('Dateien')}</option><option value="voice">{T('Sprachnachrichten')}</option><option value="links">{T('Links')}</option>
        </select>
        <select className={`pill${sf.chat ? ' on' : ''}`} value={sf.chat ?? ''} onChange={(e) => setSf({ ...sf, chat: e.target.value || undefined })} aria-label={T('Person oder Gruppe')}>
          <option value="">{T('Alle Chats')}</option>
          {chats.filter((c) => c.lastTs > 0 && c.network !== 'notes').slice(0, 60).map((c) => <option key={c.id} value={c.id}>{c.alias || c.title}</option>)}
        </select>
        <select className={`pill${sf.days ? ' on' : ''}`} value={sf.days ?? ''} onChange={(e) => setSf({ ...sf, days: Number(e.target.value) || undefined })} aria-label={T('Zeitraum')}>
          <option value="">{T('Jederzeit')}</option><option value="7">{T('Letzte 7 Tage')}</option><option value="30">{T('Letzte 30 Tage')}</option><option value="365">{T('Letztes Jahr')}</option>
        </select>
        <select className={`pill${sf.from ? ' on' : ''}`} value={sf.from ?? ''} onChange={(e) => setSf({ ...sf, from: (e.target.value || undefined) as 'me' | 'them' | undefined })} aria-label={T('Von wem')}>
          <option value="">{T('Von allen')}</option><option value="me">{T('Von mir')}</option><option value="them">{T('An mich')}</option>
        </select>
        {nets.length > 1 && <select className={`pill${sf.net ? ' on' : ''}`} value={sf.net ?? ''} onChange={(e) => setSf({ ...sf, net: (e.target.value || undefined) as Network | undefined })} aria-label={T('Messenger')}>
          <option value="">{T('Alle Messenger')}</option>{nets.map((n) => <option key={n} value={n}>{NETWORKS[n].name}</option>)}
        </select>}
      </div>}
      {showFilters && <div className="filters" role="toolbar" aria-label="Filter">
        <button className={`pill ${!filter.unread && !filter.nets.length ? 'on' : ''}`} onClick={() => setFilter({ ...filter, unread: false, nets: [] })}>{T('Alle')}</button>
        <button className={`pill ${filter.unread ? 'on' : ''}`} onClick={() => setFilter({ ...filter, unread: !filter.unread })}>{T('Ungelesen')}</button>
        {nets.map((n) => (
          <button key={n} className={`pill ${filter.nets.includes(n) ? 'on' : ''}`} onClick={() => toggleNet(n)} aria-pressed={filter.nets.includes(n)}>
            <span className="dot" style={{ background: NETWORKS[n].color }} />{NETWORKS[n].name}
            {netUnread(n) > 0 && <span className="pill-count">{netUnread(n)}</span>}
          </button>
        ))}
      </div>}
      {!q && !sel && !searchOpen && !filter.archived && !filter.snoozed && <BirthdayCard onCongrats={async (b) => {
        const c = chats.find((x) => x.id === b.chatId); if (!c) return;
        const text = greeting(b), ts = Date.now();
        if (!c.draft?.trim()) { await api.saveDraft(c.id, text, ts).catch(() => {}); onChats([{ ...c, draft: text, draftTs: ts }]); }
        onOpen(c.id);
      }} />}
      {!q && !sel && !searchOpen && !sfOn && shown.length > 2 && <Tip id="list-gestures"><b>{T('Tipp:')}</b> {T('Chat nach links wischen = löschen, nach rechts = archivieren, weit nach rechts = gelesen/ungelesen. Lange drücken = mehrere auswählen.')}</Tip>}
      {!online && <div className="banner warn">{T('Keine Verbindung zum Server. Chorus versucht es weiter …')}</div>}
      {problems.map((a) => (
        <button key={a.id} className="banner warn clickable" onClick={onFixAccount}>
          <Icon name="alert" size={18} />
          <span><b>{NETWORKS[a.network].name}</b>: {a.status.state === 'qr' || a.status.state === 'need_input' ? T('Anmeldung nicht abgeschlossen') : (a.status.message && serverText(a.status.message)) || T('nicht verbunden')}{T('. Tippen zum Beheben.')}</span>
        </button>
      ))}
      <ul className="chats" ref={listRef} onScroll={() => rowPeek(null)}>
        {!(sfOn && !q.trim()) && shown.map((c) => <ChatListItem key={c.id} c={c} active={c.id === active || (!!active && !!(c as { groupIds?: string[] }).groupIds?.includes(active))} selecting={!!sel} selected={!!sel?.has(c.id)} onAct={rowAct} onClick={rowClick} onLong={rowLong} onPeek={rowPeek} onFiles={rowFiles} />)}
        {(q.trim().length >= 2 || (sfOn && !q.trim())) && (
          <li className="search-results">
            {q.trim().length >= 3 && (
              <button className="ai-ask" onClick={askAi} disabled={aiBusy}>
                <Icon name="sparkle" size={18} /><span>{aiBusy ? T('KI sucht …') : <>{T('KI fragen:')}{' '}<b>„{q.trim()}“</b></>}</span>
              </button>
            )}
            {aiRes && (
              <div className="ai-answer">
                <p>{aiRes.answer}</p>
                {aiRes.messages.map((m) => <HitRow key={m.id} m={m} chat={byId.get(m.chatId)} onOpen={onOpenMessage} />)}
                {aiRes.scope === 'ai' && <small className="muted">{T('Gesucht in Chats mit eingeschalteter KI. In den KI-Einstellungen kannst du die Suche für alle Chats erlauben.')}</small>}
              </div>
            )}
            {hits.length > 0 && <h4 className="results-head">{T('Nachrichten')}</h4>}
            {sfOn && !hits.length && <p className="muted small" style={{ padding: '8px 14px' }}>{T('Keine Nachrichten mit diesen Filtern.')}</p>}
            {hits.map((m) => <HitRow key={m.id} m={m} chat={byId.get(m.chatId)} q={q.trim()} onOpen={onOpenMessage} />)}
          </li>
        )}
        {loading && !shown.length && !q && Array.from({ length: 8 }, (_, i) => <li key={`sk${i}`} className="skel-row" aria-hidden><b /><span><i /><i /></span></li>)}
        {!loading && !shown.length && !hits.length && !sfOn && (
          <li className="list-empty">
            {accounts.length ? (q ? T('Nichts gefunden.') : filter.archived ? T('Das Archiv ist leer.') : T('Keine Chats in dieser Ansicht.')) : (
              <>
                <p>{T('Noch kein Messenger verbunden.')}</p>
                <button className="btn primary" onClick={onAdd}>{T('Jetzt verbinden')}</button>
              </>
            )}
          </li>
        )}
      </ul>
      </div>
      {sel && (
        <div className="select-bar">
          {(() => {
            const dis = !sel.size;
            const anyUnread = selChats.some((c) => c.unread > 0);
            const allArchived = selChats.length > 0 && selChats.every((c) => c.archived);
            const allMuted = selChats.length > 0 && selChats.every((c) => c.muted);
            const allPinned = selChats.length > 0 && selChats.every((c) => c.pinned);
            const run = async (w: Parameters<typeof act>[1]) => { if ((await act(selIds, w)) !== false) done(); };
            return <>
              <button disabled={dis} onClick={() => run(anyUnread ? 'read' : 'unread')}><Icon name={anyUnread ? 'checks' : 'dot'} size={20} />{anyUnread ? T('Gelesen') : T('Ungelesen')}</button>
              <button disabled={dis} onClick={() => run(allArchived ? 'unarchive' : 'archive')}><Icon name="archive" size={20} />{allArchived ? T('Zurückholen') : T('Archivieren')}</button>
              <button disabled={dis} onClick={() => run(allMuted ? 'unmute' : 'mute')}><Icon name={allMuted ? 'bell' : 'belloff'} size={20} />{allMuted ? T('Ton an') : T('Stumm')}</button>
              {selChats.every((c) => isSnoozed(c)) && selChats.length > 0
                ? <button onClick={async () => { onChats(await unsnoozeChats(selChats, planned).catch(() => [])); done(); }}><Icon name="alarm" size={20} />{T('Einblenden')}</button>
                : <button disabled={dis} onClick={() => setSnoozeFor(selIds)}><Icon name="alarm" size={20} />{T('Später')}</button>}
              <button disabled={dis} onClick={() => run(allPinned ? 'unpin' : 'pin')}><Icon name="pin" size={20} />{allPinned ? T('Nicht mehr anheften') : T('Anheften')}</button>
              {selChats.length > 0 && <button onClick={() => run('delete')}><Icon name="trash" size={20} />{T('Löschen')}</button>}
            </>;
          })()}
        </div>
      )}
      {snoozeFor && <WhenPicker title={T('Zurückstellen')} confirm={T('Zurückstellen')} hint={T('Der Chat verschwindet aus der Liste und taucht zur gewählten Zeit oben wieder auf. Du bekommst dann eine Mitteilung.')}
        onClose={() => setSnoozeFor(null)}
        onPick={async (at) => {
          const ids = snoozeFor; setSnoozeFor(null); done();
          try { onChats(await snoozeChats(chats.filter((c) => ids.includes(c.id)), at)); flash(T('Zurückgestellt bis {0}', whenLabel(at))); }
          catch (e: any) { flash(e?.message ?? T('Fehler')); }
        }} />}
      {toast && <div className="toast">{toast}</div>}
      {peek && peek.id !== active && byId.get(peek.id) && <Peek chat={byId.get(peek.id)!} top={peek.top} left={peek.left} />}
      {accounts.length > 0 && !sel && <button className="fab mobile-only" onClick={onNew} aria-label={T('Neue Nachricht')}><Icon name="edit" /></button>}
    </section>
  );
}

/** Suchtreffer: Chat, Datum und Ausschnitt mit hervorgehobenem Suchwort */
function HitRow({ m, chat, q, onOpen }: { m: Message; chat?: Chat; q?: string; onOpen: (m: Message) => void }) {
  const text = m.text || m.transcript || m.translation || m.attachments.map((a) => a.name).join(', ');
  let snip = text;
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i > 40) snip = '…' + text.slice(i - 30);
  const parts = q && i >= 0 ? snip.split(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'i')) : [snip];
  return (
    <button className="chat-item hit" onClick={() => onOpen(m)}>
      <Avatar name={chat?.title ?? '?'} src={chat?.avatar} size={40} />
      <span className="chat-main">
        <span className="chat-top"><span className="chat-title">{chat?.title ?? 'Chat'}</span><span className="chat-time">{dayLabel(m.ts)}</span></span>
        <span className="chat-bottom"><span className="chat-preview">{m.fromMe ? T('Du: ') : chat?.kind !== 'direct' ? `${m.senderName}: ` : ''}{parts.map((p, j) => (j % 2 ? <mark key={j}>{p}</mark> : p))}</span></span>
      </span>
    </button>
  );
}

const ChatListItem = memo(function ChatListItem({ c, active, selecting, selected, onAct, onClick, onLong, onPeek, onFiles }: {
  c: Chat & { linkedNets?: Network[] }; active: boolean; selecting: boolean; selected: boolean;
  onAct: (id: string, what: 'read' | 'unread' | 'archive' | 'unarchive' | 'delete') => Promise<boolean | void>; onClick: (id: string) => void; onLong: (id: string) => void;
  onPeek: (id: string | null, el?: HTMLElement) => void; onFiles: (id: string, files: File[]) => void;
}) {
  return (
    <li>
      <SwipeRow disabled={selecting}
        left={{ icon: 'trash', label: T('Löschen'), color: 'var(--danger)', run: () => onAct(c.id, 'delete') }}
        right={{ icon: 'archive', label: c.archived ? T('Zurückholen') : T('Archivieren'), color: 'var(--ink-2)', run: () => onAct(c.id, c.archived ? 'unarchive' : 'archive') }}
        far={{ icon: c.unread ? 'checks' : 'dot', label: c.unread ? T('Gelesen') : T('Ungelesen'), color: 'var(--accent)', run: () => onAct(c.id, c.unread ? 'read' : 'unread') }}>
        <ChatRow c={c} active={active} selecting={selecting} selected={selected} onClick={() => { onPeek(null); onClick(c.id); }} onLong={() => { onPeek(null); onLong(c.id); }}
          onPeek={(el) => onPeek(el ? c.id : null, el ?? undefined)} onFiles={(f) => onFiles(c.id, f)} />
      </SwipeRow>
    </li>
  );
});

function ChatRow({ c, active, selecting, selected, onClick, onLong, onPeek, onFiles }: {
  c: Chat & { linkedNets?: Network[] }; active: boolean; selecting: boolean; selected: boolean; onClick: () => void; onLong: () => void;
  onPeek?: (el: HTMLElement | null) => void; onFiles?: (files: File[]) => void;
}) {
  const [over, setOver] = useState(false);
  const t = useRef<number | null>(null);
  const longFired = useRef(false);
  const start = () => { longFired.current = false; t.current = window.setTimeout(() => { longFired.current = true; haptic(); onLong(); }, 480); };
  const cancel = () => { if (t.current) { clearTimeout(t.current); t.current = null; } };
  useEffect(() => cancel, []);
  return (
    <button className={`chat-item ${active ? 'on' : ''} ${selected ? 'selected' : ''}${over ? ' drop-on' : ''}`}
      onMouseEnter={onPeek && !selecting ? (e) => onPeek(e.currentTarget) : undefined} onMouseLeave={onPeek ? () => onPeek(null) : undefined}
      onDragOver={onFiles ? (e) => { if (!e.dataTransfer.types.includes('Files')) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; if (!over) setOver(true); } : undefined}
      onDragLeave={() => setOver(false)}
      onDrop={onFiles ? (e) => { setOver(false); if (!e.dataTransfer.files.length) return; e.preventDefault(); onFiles([...e.dataTransfer.files]); } : undefined}
      onClick={() => { if (longFired.current) { longFired.current = false; return; } onClick(); }}
      onTouchStart={start} onTouchEnd={cancel} onTouchMove={cancel} onContextMenu={(e) => { e.preventDefault(); onLong(); }}>
      {selecting && <span className={`sel-check ${selected ? 'on' : ''}`}>{selected && <Icon name="check" size={14} />}</span>}
      <Avatar name={c.peer?.name ?? c.title} src={c.avatar} />
      <span className="chat-main">
        <span className="chat-top">
          <span className="chat-title">{c.title}</span>
          <span className={`chat-time ${c.unread && !c.muted ? 'accent' : ''}`}>{listTime(c.lastTs)}</span>
        </span>
        <span className="chat-bottom">
          <Preview id={c.id} text={(c.lastText && T(c.lastText)) || ' '} draft={!active && c.draft?.trim() ? c.draft : null} mine={c.lastMine} />
          {c.autopilot?.on && <span title={T('Autobot an')}>🤖</span>}
          {c.pinned && <Icon name="pin" size={14} className="muted-icon" />}
          {c.muted && <Icon name="belloff" size={14} className="muted-icon" />}
          {c.unread > 0 && <span className={`badge ${c.muted ? 'muted' : ''}`}>{c.unread > 99 ? '99+' : c.unread}</span>}
        </span>
      </span>
    </button>
  );
}

type SwipeAction = { icon: string; label: string; color: string; run: () => unknown };

/** Zeile zum Wischen: nach links löschen, nach rechts archivieren, weit nach rechts gelesen/ungelesen */
function SwipeRow({ children, left, right, far, disabled }: { children: React.ReactNode; left: SwipeAction; right: SwipeAction; far: SwipeAction; disabled?: boolean }) {
  const [dx, setDx] = useState(0);
  const [anim, setAnim] = useState(false);
  const s = useRef<{ x: number; y: number; dir: 0 | 1 | 2 } | null>(null); // dir: 0 offen, 1 waagrecht, 2 senkrecht
  const W = 84;
  const FAR = Math.max(170, Math.round(window.innerWidth * 0.5));
  const onStart = (e: React.TouchEvent) => { if (disabled) return; const t = e.touches[0]; s.current = { x: t.clientX, y: t.clientY, dir: 0 }; setAnim(false); };
  const onMove = (e: React.TouchEvent) => {
    const st = s.current; if (!st) return;
    const t = e.touches[0]; const ddx = t.clientX - st.x, ddy = t.clientY - st.y;
    if (st.dir === 0) { if (Math.abs(ddx) > 10 && Math.abs(ddx) > Math.abs(ddy) * 1.3) st.dir = 1; else if (Math.abs(ddy) > 10) st.dir = 2; }
    if (st.dir !== 1) return;
    setDx(Math.max(-220, Math.min(FAR + 60, ddx)));
  };
  // Zeile hinausschieben, dann Aktion; bei Abbruch (z.B. Rückfrage verneint) zurück
  const out = (to: number, run: () => unknown) => {
    setDx(to);
    setTimeout(async () => { const r = await run(); setAnim(r === false); setDx(0); }, 220);
  };
  const onEnd = () => {
    const st = s.current; s.current = null; setAnim(true);
    if (!st || st.dir !== 1) { setDx(0); return; }
    if (dx < -W) { haptic(); out(-window.innerWidth, left.run); }
    else if (dx > FAR) { haptic(); far.run(); setDx(0); }
    else if (dx > W) { haptic(); out(window.innerWidth, right.run); }
    else setDx(0);
  };
  const act = dx < 0 ? left : dx > FAR ? far : right;
  const armed = Math.abs(dx) > W;
  return (
    <div className="swipe">
      {dx !== 0 && (
        <div className={`swipe-bg ${dx < 0 ? 'to-left' : 'to-right'} ${armed ? 'armed' : ''}`} style={{ background: act.color }}>
          <span><Icon name={act.icon as any} size={20} />{act.label}</span>
        </div>
      )}
      <div className="swipe-fg" style={{ transform: dx ? `translateX(${dx}px)` : undefined, transition: anim ? 'transform .22s var(--ease-out)' : 'none' }}
        onTouchStart={onStart} onTouchMove={onMove} onTouchEnd={onEnd} onTouchCancel={onEnd}>
        {children}
      </div>
    </div>
  );
}

/** Vorschauzeile; solange jemand tippt, hüpfen dort drei Punkte in einer kleinen Blase */
function Preview({ id, text, draft, mine }: { id: string; text: string; draft?: string | null; mine?: Chat['lastMine'] }) {
  const typing = useTyping(id);
  if (typing) return <span className="chat-preview typing-text" aria-label={T('schreibt …')}><span className="list-typing"><i /><i /><i /></span></span>;
  if (draft) return <span className="chat-preview"><span className="draft-label">{T('Entwurf:')}</span> {draft.replace(/\s+/g, ' ')}</span>;
  return <span className="chat-preview">{mine && <span className="list-st"><StatusIcon s={mine} /></span>}{text}</span>;
}

/** Vorschau beim Überfahren eines Chats: die letzten Nachrichten, ohne den Chat zu öffnen (und ohne ihn als gelesen zu melden) */
const peekCache = new Map<string, { at: number; ms: Message[] }>();
function Peek({ chat, top, left }: { chat: Chat; top: number; left: number }) {
  const [ms, setMs] = useState<Message[] | null>(() => peekCache.get(chat.id)?.ms ?? null);
  useEffect(() => {
    const c = peekCache.get(chat.id);
    if (c && c.at > chat.lastTs && Date.now() - c.at < 120_000) { setMs(c.ms); return; }
    let off = false;
    api.messages(chat.id).then((r) => {
      const last = r.filter((m) => !m.deleted).slice(-6);
      peekCache.set(chat.id, { at: Date.now(), ms: last });
      if (peekCache.size > 60) peekCache.delete(peekCache.keys().next().value!);
      if (!off) setMs(last);
    }).catch(() => { if (!off) setMs([]); });
    return () => { off = true; };
  }, [chat.id, chat.lastTs]);
  const group = chat.kind !== 'direct';
  return (
    <div className="list-peek" style={{ top, left }} aria-hidden>
      <h4>{chat.title}</h4>
      {!ms && <div className="skel-chat">{[60, 42, 70].map((w, i) => <i key={i} className={i === 1 ? 'out' : ''} style={{ width: `${w}%` }} />)}</div>}
      {ms && !ms.length && <div className="peek-empty">{T('Noch keine Nachrichten.')}</div>}
      {ms?.map((m) => <div key={m.id} className={`peek-msg ${m.fromMe ? 'out' : ''}`}>{group && !m.fromMe && <b>{m.senderName}</b>}{previewOf(m) || ' '}</div>)}
    </div>
  );
}
