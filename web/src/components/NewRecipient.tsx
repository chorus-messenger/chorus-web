import { useEffect, useId, useRef, useState } from 'react';
import { api, type Account, type Chat } from '../api';
import { NETWORKS, accountTitle, byNetwork } from '../util';
import { compatible, recipientKind, type RecipientKind } from '../recipient';
import { T } from '../i18n';
import { useSubmitAlert } from '../chatForm';

const MAX_TO = 254;
const MAX_SUBJECT = 200;

/** Platzhalter nach dem, was das gewählte Konto erreichen kann */
function placeholderFor(kind: RecipientKind | null, net?: Account['network']): string {
  if (kind === 'email' || net === 'email') return T('name@example.de');
  if (net === 'telegram') return T('+49 170 1234567 oder @benutzername');
  return T('+49 170 1234567');
}

/** Ansage, wie viele Konten zum erkannten Empfänger passen */
function countText(n: number): string {
  if (n === 0) return T('Kein passendes Konto');
  return n === 1 ? T('1 passendes Konto') : T('{0} passende Konten', n);
}

/** Hinweis unter dem Empfängerfeld: Fehler (leer oder ungültig) oder die Erklärung */
function toHintText(invalid: boolean, empty: boolean): string {
  if (!invalid) return T('Telefonnummer, E-Mail-Adresse oder @Benutzername (nur Telegram)');
  return empty ? T('Bitte einen Empfänger eingeben.') : T('Bitte eine Telefonnummer mit Ländervorwahl (z. B. +49 170 1234567), eine E-Mail-Adresse oder einen @Benutzernamen eingeben.');
}

/** Formular „Neuer Empfänger“: Nummer, E-Mail-Adresse oder @Benutzername, Absenderkonto und bei E-Mail der Betreff */
export function NewRecipient({ accounts, initial = '', initialSubject = '', submitLabel, onFound, onOpen, onChat, onBusy, onClose }: Readonly<{
  accounts: Account[]; initial?: string; /** Vorbelegter Betreff (nur bei E-Mail sichtbar) */ initialSubject?: string; /** Beschriftung des Absenden-Knopfs, Standard „Chat öffnen“ */ submitLabel?: string;
  onFound: (cs: Chat[]) => void; onOpen?: (id: string) => void;
  /** Statt den Chat zu öffnen: mit dem angelegten Chat weiterarbeiten (z. B. Weiterleiten). Ein Fehler bleibt im Formular stehen. */
  onChat?: (c: Chat) => Promise<void> | void; /** Meldet, ab wann gesendet wird (Aufrufer sperrt dann Zurück und Schließen) */ onBusy?: (busy: boolean) => void; onClose: () => void;
}>) {
  const uid = useId();
  const [to, setTo] = useState(initial);
  const [touched, setTouched] = useState(false);
  const [subject, setSubject] = useState(initialSubject);
  const [acc, setAcc] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const toInput = useRef<HTMLInputElement>(null);
  const subjectInput = useRef<HTMLInputElement>(null);
  const errBox = useRef<HTMLDivElement>(null);
  const fieldAlert = useSubmitAlert();
  // Fehlerzähler: Fokus auf die Meldung bei jedem Fehler, auch bei demselben Text wie zuvor
  const [errN, setErrN] = useState(0);
  const fail = (m: string) => { setErr(m); setErrN((n) => n + 1); };
  useEffect(() => { if (errN) errBox.current?.focus(); }, [errN]);
  // Offene Anfrage nach Zurück oder Schließen: nichts mehr öffnen (onFound, der Cache, darf weiterlaufen)
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const kind = recipientKind(to);
  // Ohne erkannte Art alle Konten zeigen, sonst nur die, die den Empfänger erreichen können
  const eligible = byNetwork(accounts.filter((a) => a.network !== 'notes' && (!kind || compatible(a.network, kind))));
  const connected = (a: Account) => a.status.state === 'connected';
  // Wird das gewählte Konto unpassend oder getrennt, springt die Auswahl auf das erste brauchbare
  const chosen = eligible.find((a) => a.id === acc && connected(a)) ?? eligible.find(connected);
  const needsSubject = kind === 'email';
  // Ändert sich die Zahl passender Konten (andere Empfängerart erkannt), kurz ansagen, nicht bei jedem Tastendruck
  const n = eligible.length;
  const prevN = useRef(n);
  const [count, setCount] = useState('');
  useEffect(() => {
    if (prevN.current === n) return;
    prevN.current = n;
    setCount(countText(n));
  }, [n]);
  // Beim Aushängen mitten im Senden die Sperre des Aufrufers wieder lösen
  useEffect(() => { onBusy?.(busy); return () => { if (busy) onBusy?.(false); }; }, [busy]); // eslint-disable-line react-hooks/exhaustive-deps
  // Erscheint das Betrefffeld erst nach Eingabe einer E-Mail-Adresse, kurz ansagen
  const prevSubject = useRef(needsSubject);
  useEffect(() => {
    // An eine womöglich gleichzeitige Ansage der Kontenzahl anhängen, damit keine verloren geht
    const txt = T('Betrefffeld eingeblendet');
    if (needsSubject && !prevSubject.current) setCount((c) => (c.includes(txt) ? c : c ? `${c}. ${txt}` : txt));
    prevSubject.current = needsSubject;
  }, [needsSubject]);
  // Ansage nach etwa 3 s leeren, damit sie beim erneuten Auftreten wieder vorgelesen wird
  useEffect(() => {
    if (!count) return;
    const t = setTimeout(() => setCount(''), 3000);
    return () => clearTimeout(t);
  }, [count]);
  const invalid = touched && !kind;
  const noSubject = touched && needsSubject && !subject.trim();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setTouched(true); setErr(''); setCount('');
    // Fehlende Angaben zeigen, statt den Knopf stumm zu sperren
    if (!kind) { fieldAlert.report(toInput.current); return; }
    if (needsSubject && !subject.trim()) { fieldAlert.report(subjectInput.current); return; }
    if (!chosen) { fail(eligible.length ? T('Das passende Konto ist gerade nicht verbunden.') : T('Für diesen Empfänger passt kein verbundenes Konto. Telefonnummern gehen über WhatsApp, Signal oder Telegram, E-Mail-Adressen über ein E-Mail-Konto.')); return; }
    setBusy(true);
    try {
      const c = await api.startChat(chosen.id, to.trim(), needsSubject ? subject.trim() : undefined);
      onFound([c]);
      if (onChat) { if (!alive.current) return; await onChat(c); if (alive.current) onClose(); }
      else if (alive.current) { onOpen?.(c.id); onClose(); }
    } catch (ex: any) { if (alive.current) fail(ex.message); }
    finally { setBusy(false); }
  };

  return (
    <form className="recipient-form" onSubmit={submit} noValidate>
      <div className="field">
        <label htmlFor={`${uid}-to`}>{T('Empfänger')}</label>
        <input ref={toInput} id={`${uid}-to`} className="input" autoFocus autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
          inputMode={kind === 'email' || chosen?.network === 'email' ? 'email' : 'text'}
          maxLength={MAX_TO} placeholder={placeholderFor(kind, chosen?.network)} value={to}
          aria-required="true" aria-invalid={invalid || undefined} aria-describedby={`${uid}-to-hint`}
          onChange={(e) => { setTo(e.target.value); setErr(''); setCount(''); fieldAlert.clear(); }} onBlur={() => { if (to.trim()) setTouched(true); }} />
        <small key={fieldAlert.n} id={`${uid}-to-hint`} className={invalid ? 'field-bad' : 'muted'} role={invalid ? fieldAlert.role : undefined}>
          {toHintText(invalid, !to.trim())}
        </small>
      </div>

      <fieldset className="recipient-via">
        <legend>{T('Senden über')}</legend>
        {eligible.length ? eligible.map((a) => (
          <label key={a.id} className={`radio-row${connected(a) ? '' : ' off'}`}>
            <input type="radio" name={`${uid}-via`} checked={chosen?.id === a.id} disabled={!connected(a)} onChange={() => setAcc(a.id)} />
            <span className="dot" style={{ background: NETWORKS[a.network].color }} />
            <span>{accountTitle(a, accounts)}{connected(a) ? '' : <small className="muted">{T(' · nicht verbunden')}</small>}</span>
          </label>
        )) : <p className="muted small">{T('Für diesen Empfänger passt kein verbundenes Konto. Telefonnummern gehen über WhatsApp, Signal oder Telegram, E-Mail-Adressen über ein E-Mail-Konto.')}</p>}
        {!!eligible.length && !chosen && <p className="muted small">{T('Das passende Konto ist gerade nicht verbunden.')}</p>}
      </fieldset>

      {needsSubject && (
        <div className="field">
          <label htmlFor={`${uid}-subject`}>{T('Betreff')}</label>
          <input ref={subjectInput} id={`${uid}-subject`} className="input" autoComplete="off" maxLength={MAX_SUBJECT} aria-required="true" aria-invalid={noSubject || undefined} aria-describedby={noSubject ? `${uid}-subject-hint` : undefined} value={subject} onChange={(e) => { setSubject(e.target.value); setErr(''); fieldAlert.clear(); }} />
          {noSubject && <small key={fieldAlert.n} id={`${uid}-subject-hint`} className="field-bad" role={fieldAlert.role}>{T('Bitte einen Betreff eingeben.')}</small>}
        </div>
      )}

      {err && <div ref={errBox} tabIndex={-1} className="error">{err}</div>}
      <span role="status" className="sr-only">{busy ? (onChat ? T('Wird weitergeleitet …') : T('Chat wird geöffnet …')) : ''}</span>
      <span role="status" className="sr-only">{count}</span>
      <button type="submit" className="btn primary" aria-disabled={busy || undefined} aria-busy={busy}>{busy && <span className="spinner" aria-hidden="true" />}{submitLabel ?? T('Chat öffnen')}</button>
    </form>
  );
}
