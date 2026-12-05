import { useEffect, useMemo, useRef, useState } from 'react';
import { api, serverText, type Account, type Chat } from '../api';
import { NETWORKS } from '../util';
import { Avatar } from './Rail';
import { Icon } from './Icon';
import { T, lang, locale } from '../i18n';
import { setBroadcast, useBroadcast } from '../broadcastState';
import { recipientKind } from '../recipient';
import { trapTab, useReturnFocus } from '../focusTrap';
import { NewRecipient } from './NewRecipient';

const MAX_BULK = 50;

/** Titel im Dialogkopf */
function headTitleOf(view: 'list' | 'new', bulk: boolean): string {
  if (view === 'new') return T('Neuer Empfänger');
  return bulk ? T('Massen-Nachricht') : T('Neue Nachricht');
}
/** Fokus an den Ursprung zurückgeben, sonst ins Suchfeld */
const focusOrigin = (target: HTMLElement | null, fallback: HTMLElement | null) => (target ?? fallback)?.focus();

/** „Neue Nachricht“: Kontakt oder Gruppe suchen oder über „+“ an einen neuen Empfänger schreiben (Nummer, E-Mail, @Name) */
export function NewChat({ chats, accounts, onOpen, onClose, onFound }: {
  chats: Chat[]; accounts: Account[]; onOpen: (id: string) => void; onClose: () => void; onFound: (cs: Chat[]) => void;
}) {
  const [q, setQ] = useState('');
  // Ansicht: Liste oder Formular für einen neuen Empfänger (im selben Dialog)
  const [view, setView] = useState<'list' | 'new'>('list');
  const [prefill, setPrefill] = useState('');
  const plusRef = useRef<HTMLButtonElement>(null);
  const hintRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const modal = useRef<HTMLDivElement>(null);
  const origin = useRef<'plus' | 'hint'>('plus');
  // Das Suchfeld fokussiert sich nur beim ersten Öffnen selbst, nicht beim Zurück aus dem Formular
  const [fresh, setFresh] = useState(true);
  useReturnFocus(() => [...document.querySelectorAll<HTMLElement>('[data-opener="new-chat"]')].find((e) => e.getClientRects().length > 0) ?? null);
  const openForm = (to: string, from: 'plus' | 'hint') => { origin.current = from; setFresh(false); setPrefill(to); setView('new'); };
  // Zurück: Fokus dorthin, woher man kam („+“ oder Hinweis), sonst ins Suchfeld
  const backToList = () => {
    setView('list');
    requestAnimationFrame(() => focusOrigin(origin.current === 'hint' ? hintRef.current : plusRef.current, searchRef.current));
  };
  // Massen-Nachricht: mehrere Empfänger auswählen, jeder bekommt die Nachricht einzeln über seinen Messenger
  const [bulk, setBulk] = useState(false);
  const [picked, setPicked] = useState<Chat[]>([]);
  const [text, setText] = useState('');
  const job = useBroadcast();
  useEffect(() => { api.broadcastJob().then(setBroadcast).catch(() => {}); }, []);
  const toggle = (c: Chat) => setPicked((p) => p.some((x) => x.id === c.id) ? p.filter((x) => x.id !== c.id) : p.length >= MAX_BULK ? p : [...p, c]);
  const sendBulk = async () => {
    setBusy(true); setErr('');
    try { setBroadcast(await api.broadcast(picked.map((c) => c.id), text.trim())); setPicked([]); setText(''); }
    catch (e: any) { setErr(serverText(e.message)); }
    finally { setBusy(false); }
  };
  const waSecs = picked.filter((c) => c.network === 'whatsapp').length * 6.5 + picked.filter((c) => c.network !== 'whatsapp').length * 2.5;
  // Kontakte ohne Nachrichten lädt die Chatliste nicht immer mit (Limit), daher zusätzlich auf dem Server suchen
  const [found, setFound] = useState<Chat[]>([]);
  useEffect(() => {
    const s = q.trim();
    if (s.length < 2) { setFound([]); return; }
    let off = false;
    const t = setTimeout(() => { api.searchChats(s).then((cs) => { if (!off) setFound(cs); }).catch(() => {}); }, 200);
    return () => { off = true; clearTimeout(t); };
  }, [q]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    const known = new Set(chats.map((c) => c.id));
    return [...chats, ...found.filter((c) => !known.has(c.id))]
      .filter((c) => c.network !== 'notes' || !bulk)
      .filter((c) => !s || c.title.toLowerCase().includes(s) || c.remoteId.toLowerCase().includes(s))
      .sort((a, b) => Number(a.kind !== 'direct') - Number(b.kind !== 'direct') || a.title.localeCompare(b.title, locale))
      .slice(0, 300);
  }, [chats, found, q, bulk]);
  const kind = recipientKind(q);


  return (
    <div className="modal-bg" onClick={onClose}>
      <div ref={modal} tabIndex={-1} className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="newchat-title"
        onKeyDown={(e) => {
          if (e.key === 'Escape') { e.stopPropagation(); if (view === 'new') backToList(); else onClose(); }
          else trapTab(e, modal.current);
        }}>
        <header className="modal-head">
          {view === 'new' && <button className="icon-btn" onClick={backToList} aria-label={T('Zurück')}><Icon name="back" /></button>}
          <h2 id="newchat-title">{headTitleOf(view, bulk)}</h2>
          {view === 'list' && <button className={`icon-btn${bulk ? ' on' : ''}`} onClick={() => { setBulk((v) => !v); setErr(''); }} aria-label={T('Massen-Nachricht')} aria-pressed={bulk} title={T('Eine Nachricht einzeln an mehrere Kontakte')}><Icon name="megaphone" /></button>}
          <button className="icon-btn" onClick={onClose} aria-label={T('Schließen')}><Icon name="close" /></button>
        </header>
        {view === 'new' ? (
          <div className="modal-body">
            <NewRecipient accounts={accounts} initial={prefill} onFound={onFound} onOpen={onOpen} onClose={onClose} />
          </div>
        ) : (
        <div className="modal-body newchat">
          <div className="newchat-bar">
            <div className="search">
              <Icon name="search" size={18} />
              <input ref={searchRef} autoFocus={fresh} autoComplete="off" autoCorrect="off" enterKeyHint="search" aria-label={T('Suchen')} placeholder={T('Name, Gruppe, Nummer oder E-Mail')} value={q} onChange={(e) => { setQ(e.target.value); setErr(''); }} />
            </div>
            {!bulk && <button ref={plusRef} className="icon-btn" onClick={() => openForm('', 'plus')} aria-label={T('Neuer Empfänger')} title={T('Neuer Empfänger')}><Icon name="plus" /></button>}
          </div>
          {bulk && (
            <div className="bc-compose">
              {job && (job.running || job.done + job.failed > 0) && (
                <div className="stack">
                  <div className="bc-progress"><i style={{ width: `${((job.done + job.failed) / job.total) * 100}%` }} /></div>
                  <small className="muted">{job.running ? T('Sende {0} von {1}{2} …', job.done + job.failed + 1, job.total, job.current ? ` · ${job.current}` : '') : T('Fertig: {0} gesendet{1}', job.done, job.failed ? T(', {0} fehlgeschlagen', job.failed) : '')}</small>
                </div>
              )}
              {picked.length > 0 && (
                <div className="bc-picked">
                  {picked.map((c) => <button key={c.id} className="bc-chip" onClick={() => toggle(c)}><span className="dot" style={{ background: NETWORKS[c.network].color }} />{c.title}<Icon name="close" size={14} /></button>)}
                </div>
              )}
              <textarea className="input" placeholder={T('Nachricht an alle – {name} wird durch den Vornamen ersetzt')} value={text} onChange={(e) => setText(e.target.value)} />
              <div className="row gap">
                <small className="muted" style={{ flex: 1 }}>{picked.length ? T('{0} Empfänger · jeder bekommt sie einzeln, mit kurzen Pausen (ca. {1} s)', picked.length, Math.round(waSecs)) : T('Wähle unten bis zu {0} Kontakte aus.', MAX_BULK)}</small>
                <button className="btn primary" disabled={busy || !picked.length || !text.trim() || !!job?.running} onClick={sendBulk}>{busy ? <span className="spinner" /> : T('Senden')}</button>
              </div>
              {err && <div className="error" role="alert">{err}</div>}
            </div>
          )}
          {!bulk && kind && (
            <button ref={hintRef} className="newchat-hint" onClick={() => openForm(q.trim(), 'hint')}>
              <Icon name="plus" size={18} /><span>{T('An {0} schreiben …', q.trim())}</span>
            </button>
          )}
          <ul className="chats">
            {list.map((c) => (
              <li key={c.id}>
                <button className={`chat-item${bulk && picked.some((x) => x.id === c.id) ? ' picked' : ''}`} onClick={() => { if (bulk) return toggle(c); onFound([c]); onOpen(c.id); onClose(); }}>
                  <Avatar name={c.title} src={c.avatar} />
                  <span className="chat-main">
                    <span className="chat-top"><span className="chat-title">{c.title}</span></span>
                    <span className="chat-bottom"><span className="chat-preview">{c.kind === 'group' ? T('Gruppe') : c.kind === 'channel' ? T('Kanal') : T('Kontakt')} · {NETWORKS[c.network].name}</span></span>
                  </span>
                  {bulk && picked.some((x) => x.id === c.id) && <Icon name="check" className="bc-tick" />}
                </button>
              </li>
            ))}
            {!list.length && !kind && <li className="list-empty">{T('Nichts gefunden. Du kannst auch eine Nummer oder E-Mail-Adresse eingeben.')}</li>}
          </ul>
        </div>
        )}
      </div>
    </div>
  );
}
