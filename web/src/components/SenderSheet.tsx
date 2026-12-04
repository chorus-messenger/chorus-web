import { useEffect, useId, useRef, useState } from 'react';
import { api, serverText, type Account, type Chat, type SenderOption } from '../api';
import { NETWORKS, accountName } from '../util';
import { trapTab, useReturnFocus } from '../focusTrap';
import { Icon } from './Icon';
import { T } from '../i18n';
import { useSubmitAlert } from '../chatForm';

const AUTO = 'auto';
const MAX_SUBJECT = 200;

/** „Senden über“ im Chat: Konto für diesen Kontakt wählen, vorhandenen Chat nehmen oder dort einen neuen beginnen.
 *  Die Auswahl (Radios, auch per Pfeiltasten) ändert nichts; erst „Übernehmen“ führt sie aus. */
const optKey = (o: SenderOption) => (o.chatId ? `chat:${o.chatId}` : `new:${o.accountId}`);

/** Gültige Auswahl behalten, sonst die Vorauswahl: festes Konto, „Automatisch“ (nur bei Verknüpfung) oder der Chat selbst */
function nextPick(p: string | null, keys: Set<string>, fallback: string): string {
  return p && (p === AUTO || keys.has(p)) ? p : fallback;
}

/** Auswahl ausführen: „Automatisch“, vorhandenen Chat als Sendeweg setzen oder dort einen neuen Chat beginnen */
function applyPick(chatId: string, pick: string, opt: SenderOption | undefined, subject: string): Promise<Chat[]> {
  if (pick === AUTO) return api.setVia(chatId, null);
  if (opt?.chatId) return api.setVia(chatId, opt.chatId);
  return api.sendFrom(chatId, opt!.accountId, opt!.needsSubject ? subject : undefined);
}

export function SenderSheet({ chat, sendChat, linked, accounts, onChats, onClose }: Readonly<{
  chat: Chat; sendChat: Chat; linked: Chat[]; accounts: Account[]; onChats: (cs: Chat[]) => void; onClose: () => void;
}>) {
  const uid = useId();
  const dialog = useRef<HTMLDivElement>(null);
  // Eine späte Antwort darf ein inzwischen neu geöffnetes Sheet nicht schließen (das Cache-Update läuft trotzdem)
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [data, setData] = useState<{ options: SenderOption[]; subject: string } | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [reload, setReload] = useState(0);
  const [subject, setSubject] = useState('');
  const [pick, setPick] = useState<string | null>(null);
  const [subjErr, setSubjErr] = useState(false);
  const fieldAlert = useSubmitAlert();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const linkedAll = linked.length > 1;
  const via = linked.find((c) => c.sendVia)?.sendVia ?? null;

  useReturnFocus(() => document.querySelector<HTMLElement>('.via-chip'));
  useEffect(() => { dialog.current?.focus(); }, []);

  useEffect(() => {
    let off = false;
    setLoadErr('');
    api.senders(chat.id).then((r) => {
      if (off) return;
      setData(r);
      setSubject((s) => s || r.subject);
      // Vorauswahl: festes Konto, sonst „Automatisch“ (nur bei Verknüpfung), sonst der Chat selbst; eine gültige Auswahl bleibt
      const keys = new Set(r.options.map(optKey));
      const fallback = linkedAll && !via ? AUTO : `chat:${via ?? sendChat.id}`;
      setPick((p) => nextPick(p, keys, fallback));
    }).catch((e: any) => { if (!off) setLoadErr(serverText(e.message)); });
    return () => { off = true; };
  }, [chat.id, reload]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (loadErr) dialog.current?.querySelector<HTMLButtonElement>('.retry')?.focus(); }, [loadErr]);
  useEffect(() => {
    // Fokus aufs gewählte Radio, wenn er noch am Dialog selbst liegt oder verloren ging; wer schon weiter ist, behält seinen Fokus
    const a = document.activeElement;
    if (!data || !(a === dialog.current || !a || a === document.body)) return;
    (dialog.current?.querySelector<HTMLInputElement>('input[type=radio]:checked') ?? dialog.current)?.focus();
  }, [data, pick]);

  const labelOf = (o: SenderOption) => {
    const a = accounts.find((x) => x.id === o.accountId);
    return a ? accountName(a, accounts) : NETWORKS[o.network].name;
  };
  const newOpt = data?.options.find((o) => `new:${o.accountId}` === pick);
  const needSubject = !!newOpt?.needsSubject;
  const noSubject = needSubject && !subject.trim();

  const apply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !data || !pick) return;
    const subjectSel = `#${CSS.escape(uid + '-subject')}`;
    if (noSubject) { setSubjErr(true); fieldAlert.report(dialog.current?.querySelector<HTMLInputElement>(subjectSel) ?? null); return; }
    const opt = data.options.find((o) => optKey(o) === pick);
    if (pick !== AUTO && opt?.chatId && !linkedAll) { onClose(); return; } // der Chat selbst: nichts zu ändern
    setBusy(true); setErr('');
    try {
      const cs = await applyPick(chat.id, pick, opt, subject.trim());
      onChats(cs);
      if (alive.current) onClose();
    } catch (ex: any) { if (alive.current) { setErr(serverText(ex.message)); setBusy(false); } }
  };

  return (
    <div className="modal-bg" onClick={onClose}>
      <div ref={dialog} tabIndex={-1} className="modal sender-sheet" role="dialog" aria-modal="true" aria-labelledby={`${uid}-t`}
        onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } else trapTab(e, dialog.current); }}>
        <header className="modal-head">
          <h2 id={`${uid}-t`}>{T('Senden über')}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={T('Schließen')}><Icon name="close" /></button>
        </header>
        <form className="modal-body recipient-form" onSubmit={apply} noValidate>
          {!data && !loadErr && <p className="muted" role="status">{T('Lade Absender …')}</p>}
          {loadErr && (
            <div className="stack">
              <div id={`${uid}-loaderr`} className="error" role="alert">{loadErr}</div>
              <button type="button" className="btn retry" aria-describedby={`${uid}-loaderr`} onClick={() => { setReload((n) => n + 1); dialog.current?.focus(); }}>{T('Erneut versuchen')}</button>
            </div>
          )}
          {data && (
            <fieldset className="recipient-via" onKeyDown={(e) => { if (busy && e.key.startsWith('Arrow')) e.preventDefault(); }}>
              <legend className="sr-only">{T('Konto auswählen')}</legend>
              {linkedAll && (
                <label className="radio-row">
                  <input type="radio" name={`${uid}-via`} checked={pick === AUTO} onChange={() => { if (!busy) { setPick(AUTO); setSubjErr(false); setErr(''); } }} />
                  <span>{T('Automatisch')}{' '}<small className="muted">{T('(wo zuletzt geschrieben wurde)')}</small></span>
                </label>
              )}
              {data.options.map((o) => {
                const key = optKey(o);
                return (
                  <label key={key} className={`radio-row${o.connected ? '' : ' off'}`}>
                    <input type="radio" name={`${uid}-via`} checked={pick === key} aria-disabled={busy || undefined} disabled={!o.connected} onChange={() => { if (!busy) { setPick(key); setSubjErr(false); setErr(''); } }} />
                    <span className="dot" style={{ background: NETWORKS[o.network].color }} />
                    <span>
                      {o.chatId ? <>{NETWORKS[o.network].name}{labelOf(o) !== NETWORKS[o.network].name ? ` · ${labelOf(o)}` : ''}</> : <>{labelOf(o)}{' '}<small className="muted">{T('Neuer Chat an {0}', o.to ?? '')}</small></>}
                      {!o.connected && <small className="muted">{T(' · nicht verbunden')}</small>}
                    </span>
                  </label>
                );
              })}
              {!data.options.length && <p className="muted small">{T('Für diesen Kontakt ist keine weitere Nummer oder Adresse bekannt.')}</p>}
            </fieldset>
          )}
          <span role="status" className="sr-only">{needSubject ? T('Betreff erforderlich') : ''}</span>
          {needSubject && (
            <div className="field">
              <label htmlFor={`${uid}-subject`}>{T('Betreff')}</label>
              <input id={`${uid}-subject`} className="input" autoComplete="off" maxLength={MAX_SUBJECT} aria-required="true" aria-invalid={(subjErr && noSubject) || undefined} aria-describedby={subjErr && noSubject ? `${uid}-subject-hint` : undefined} value={subject} onChange={(e) => { setSubject(e.target.value); setSubjErr(false); setErr(''); fieldAlert.clear(); }} />
              {subjErr && noSubject && <small key={fieldAlert.n} id={`${uid}-subject-hint`} className="field-bad" role={fieldAlert.role}>{T('Bitte einen Betreff eingeben.')}</small>}
            </div>
          )}
          {err && <div className="error" role="alert">{err}</div>}
          <span role="status" className="sr-only">{busy ? T('Wird übernommen …') : ''}</span>
          {data && <button type="submit" className="btn primary" aria-disabled={busy || !pick} aria-busy={busy}>{busy && <span className="spinner" aria-hidden="true" />}{T('Übernehmen')}</button>}
        </form>
      </div>
    </div>
  );
}
