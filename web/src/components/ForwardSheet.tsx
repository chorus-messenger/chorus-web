import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type Account, type Chat, type Message } from '../api';
import { trapTab, useReturnFocus } from '../focusTrap';
import { recipientKind } from '../recipient';
import { NewRecipient } from './NewRecipient';
import { NETWORKS } from '../util';
import { Icon } from './Icon';
import { previewOf } from './Message';
import { T } from '../i18n';

/** Nachricht weiterleiten: einen oder mehrere Zielchats wählen, auch bei anderen Messengern */
export function ForwardSheet({ message, blocked, accounts = [], sourceSubject = '', origin, onFound, onClose, onDone }: { message: Message; accounts?: Account[]; /** Woher der Dialog geöffnet wurde: Weiterleiten-Knopf über dem Eingabefeld oder Nachrichtenmenü (bestimmt den Rückfokus) */ origin: 'chip' | 'message'; /** Vorbelegter Betreff für eine neue E-Mail-Adresse (Titel des Quellchats, nur bei Mail-Quelle) */ sourceSubject?: string; /** Neu angelegte Zielchats in die Chatliste übernehmen */ onFound?: (cs: Chat[]) => void; /** Ziel mit ungespeichertem oder gerade gespeichertem Betreff */ blocked?: (chatId: string) => boolean; onClose: () => void; onDone: (t: string) => void }) {
  const [view, setView] = useState<'list' | 'new'>('list');
  const [prefill, setPrefill] = useState('');
  const modal = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const plusRef = useRef<HTMLButtonElement>(null);
  const [newBusy, setNewBusy] = useState(false);
  // Gemeinsame synchrone Sperre für alle Sendewege (State kommt zu spät für schnelle Doppelklicks)
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // Fokus zurück: Weiterleiten-Knopf über dem Eingabefeld, sonst die Blase der Nachricht (Nachrichtenmenü), sonst der Chatbereich.
  // Bewusst nicht das Textfeld, sonst geht auf dem Handy die Tastatur auf.
  useReturnFocus(() => {
    // tabindex nur setzen, wenn keiner da ist, und nach dem Fokusverlust wieder entfernen
    const focusable = (el: HTMLElement | null) => {
      if (el && !el.hasAttribute('tabindex')) {
        el.tabIndex = -1;
        const drop = () => el.removeAttribute('tabindex');
        el.addEventListener('blur', drop, { once: true });
        // Kommt der Fokus nicht an, den Notbehelf wieder entfernen
        requestAnimationFrame(() => { if (document.activeElement !== el) { el.removeEventListener('blur', drop); drop(); } });
      }
      return el;
    };
    const chip = origin === 'chip' ? document.querySelector<HTMLElement>('.fwd-chip') : null;
    return chip ?? focusable(document.querySelector<HTMLElement>(`[data-id="${CSS.escape(message.id)}"]`)) ?? focusable(document.querySelector<HTMLElement>('.pane-chat'));
  }, origin === 'chip');
  // Dialog einmal fokussieren, damit Escape und Tab-Falle greifen
  useEffect(() => { modal.current?.focus(); }, []);
  // Nach „Zurück“ dort weitermachen, wo man hergekommen ist: beim „+“-Knopf (der Zurück-Knopf wird ausgehängt)
  const prevView = useRef(view);
  useEffect(() => {
    if (prevView.current === 'new' && view === 'list') plusRef.current?.focus();
    prevView.current = view;
  }, [view]);
  const [all, setAll] = useState<Chat[] | null>(null);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [errN, setErrN] = useState(0);
  // Fehlerzähler: die Meldung wird bei jedem Fehlversuch neu eingehängt und angesagt, auch bei gleichem Text
  const fail = (m: string) => { setErr(m); setErrN((n) => n + 1); };
  useEffect(() => { api.chats().then(setAll).catch((e: any) => fail(e.message ?? T('Fehler'))); }, []);
  const s = q.trim().toLowerCase();
  const list = useMemo(() => (all ?? [])
    .filter((c) => c.kind !== 'channel' && (!s || name(c).toLowerCase().includes(s) || (c.info?.phone ?? '').replace(/\s/g, '').includes(s.replace(/\s/g, ''))))
    .sort((a, b) => Number(!!a.archived) - Number(!!b.archived) || b.lastTs - a.lastTs)
    .slice(0, 60), [all, s]);
  const kind = recipientKind(q);
  const openNew = (to: string) => { if (locked) return; setPrefill(to); setErr(''); setView('new'); };
  /** Neuer Empfänger: Chat anlegen (macht NewRecipient), dann die Nachricht dorthin senden. Fehler bleiben im Formular. */
  const forwardTo = async (c: Chat) => {
    if (blocked?.(c.id)) throw new Error(T('Bitte erst den Betreff speichern.'));
    if (inFlight.current) return; // läuft schon: still aussteigen
    inFlight.current = true; setBusy(true);
    try { await api.forward(message.id, [c.id]); }
    finally { inFlight.current = false; if (alive.current) setBusy(false); }
    if (alive.current) onDone(T('Weitergeleitet'));
  };
  const toggle = (id: string) => {
    setErr('');
    if (!sel.includes(id) && sel.length >= 20) { fail(T('Höchstens 20 Chats')); return; }
    setSel((x) => (x.includes(id) ? x.filter((y) => y !== id) : [...x, id]));
  };
  const send = async () => {
    if (locked || inFlight.current) return;
    if (!sel.length) { fail(T('Bitte mindestens einen Chat wählen.')); return; }
    if (blocked && sel.some(blocked)) { fail(T('Bitte erst den Betreff speichern.')); return; }
    inFlight.current = true; setBusy(true); setErr('');
    try { await api.forward(message.id, sel); if (alive.current) onDone(sel.length === 1 ? T('Weitergeleitet') : T('An {0} Chats weitergeleitet', sel.length)); }
    catch (e: any) { if (alive.current) fail(e.message ?? T('Fehler')); }
    finally { inFlight.current = false; if (alive.current) setBusy(false); }
  };
  const locked = busy || newBusy;
  const shown = useMemo(() => preview(previewOf(message)), [message]);
  const capped = list.length >= 60;
  // Ansage für Screenreader: Zustand der Liste, erkannter Hinweis, Senden, Limit
  // In der Ansicht „Neuer Empfänger“ sagt nur NewRecipient etwas an
  const live = view === 'new' ? '' : [
    locked ? T('Wird weitergeleitet …') : '',
    !all ? (err ? '' : T('Lädt …')) : list.length ? T('{0} Chats gefunden', list.length) : T('Keine Chats gefunden'),
    sel.length >= 20 ? T('Höchstens 20 Chats') : '',
  ].filter(Boolean).join('. ');
  return (
    <div className="modal-bg" onClick={() => { if (!locked) onClose(); }}>
      <div ref={modal} tabIndex={-1} className="modal fwd-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="fwd-title" aria-describedby="fwd-preview"
        onKeyDown={(e) => {
          if (e.key === 'Escape') { e.stopPropagation(); if (locked) return; if (view === 'new') setView('list'); else onClose(); }
          else trapTab(e, modal.current);
        }}>
        <header className="modal-head">
          {view === 'new' && <button className="icon-btn" disabled={locked} onClick={() => setView('list')} aria-label={T('Zurück')}><Icon name="back" /></button>}
          <h2 id="fwd-title">{view === 'new' ? T('Neuer Empfänger') : T('Weiterleiten')}</h2>
          <button className="icon-btn" disabled={locked} onClick={onClose} aria-label={T('Schließen')}><Icon name="close" /></button>
        </header>
        <div className="modal-body">
          <div role="status" aria-live="polite" className="sr-only">{live}</div>
          <p id="fwd-preview" className="fwd-preview">{shown || T('Anhang')}</p>
          {view === 'new' ? (
            <NewRecipient accounts={accounts} initial={prefill} initialSubject={sourceSubject} submitLabel={T('Weiterleiten')} onFound={(cs) => onFound?.(cs)} onChat={forwardTo} onBusy={setNewBusy} onClose={() => {}} />
          ) : (<>
          <div className="fwd-tools">
            <input ref={searchRef} type="search" className="input" aria-label={T('Chat suchen')} placeholder={T('Chat suchen')} value={q} onChange={(e) => setQ(e.target.value)} />
            <button ref={plusRef} className="icon-btn" aria-disabled={locked || undefined} onClick={() => openNew(kind ? q.trim() : '')} aria-label={T('Neuer Empfänger')} title={T('Neuer Empfänger')}><Icon name="plus" /></button>
          </div>
          {kind && (
            <button className="newchat-hint" aria-disabled={locked || undefined} onClick={() => openNew(q.trim())}>
              <Icon name="plus" size={18} /><span>{T('An {0} weiterleiten …', q.trim())}</span>
            </button>
          )}
          <ul className="fwd-list" role="list" aria-label={T('Chats zum Weiterleiten')}>
            {list.map((c) => {
              const on = sel.includes(c.id);
              return (
                <li key={c.id}><label className={`${on ? 'on' : ''}${!on && sel.length >= 20 ? ' cap' : ''}`.trim()}>
                  <input type="checkbox" checked={on} aria-disabled={(!on && sel.length >= 20) || undefined} onChange={() => toggle(c.id)} />
                  <span className="dot" style={{ background: NETWORKS[c.network].color }} />
                  <b>{name(c)}</b><span className="sr-only">, </span><small>{NETWORKS[c.network].name}{c.kind === 'group' ? T(' · Gruppe') : ''}</small>
                </label></li>
              );
            })}
            {all && !list.length && <li className="muted small">{T('Kein passender Chat.')}</li>}
            {!all && !err && <li className="muted small">{T('Lädt …')}</li>}
          </ul>
          {err && <p key={errN} role="alert" className="error">{err}</p>}
          {sel.length > 0 && <p className="muted small">{T('{0} von 20 gewählt', sel.length)}</p>}
          {capped && <p className="muted small">{T('Weitere Chats über die Suche finden')}</p>}
          <button className="btn primary" aria-disabled={!sel.length || locked} aria-busy={locked} onClick={send}>
            <Icon name="forward" size={18} />{busy ? T('Wird gesendet …') : sel.length > 1 ? T('An {0} Chats senden', sel.length) : T('Senden')}
          </button>
          </>)}
        </div>
      </div>
    </div>
  );
}

/** Vorschau grapheme-sicher auf 140 Zeichen kürzen */
const preview = (t: string) => {
  // Segmente des Originals lesen und nach 141 abbrechen: nichts wird mitten in einem Zeichen zerschnitten
  const it: Iterable<string> = typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? (function* () { for (const x of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(t)) yield x.segment; })()
    : Array.from(t);
  const out: string[] = [];
  for (const g of it) { if (out.length === 140) return `${out.join('')}…`; out.push(g); }
  return t;
};
const name = (c: Chat) => c.alias || (c.peer ? `${c.peer.name} · ${c.title}` : c.title);
