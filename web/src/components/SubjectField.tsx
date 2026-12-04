import { useEffect, useId, useRef, useState } from 'react';
import { T } from '../i18n';
import { isSubjectBusy, markSubjectSaving, useSubjectBusy } from '../chatForm';

const MAX_SUBJECT = 200;

/** Nach einem fehlgeschlagenen Enter den Fokus im Feld halten, außer ein Dialog ist offen oder er ist woanders hin */
const refocus = (el: HTMLElement | null) => requestAnimationFrame(() => {
  const a = document.activeElement;
  if (!document.querySelector('[aria-modal="true"]') && (!a || a === document.body || a === el)) el?.focus();
});

/** Gibt es nichts zu speichern? 'reset': leer beim Verlassen, 'empty': leer bei Enter (Meldung), 'clean': unverändert,
 *  'skip': derselbe abgelehnte Wert beim Verlassen */
function nothingToSave(trimmed: string, title: string, viaEnter: boolean, failed: string | null): 'reset' | 'empty' | 'clean' | 'skip' | null {
  if (!trimmed) return viaEnter ? 'empty' : 'reset';
  if (trimmed === title.trim()) return 'clean';
  return !viaEnter && trimmed === failed ? 'skip' : null;
}

function statusText(busy: boolean, saved: boolean, savedAs: string): string {
  if (busy) return T('Speichern …');
  if (!saved) return '';
  return savedAs ? T('Gespeichert als {0}', savedAs) : T('Gespeichert');
}

/** Betreff einer neuen E-Mail, solange noch nichts gesendet ist. Speichert bei Enter oder beim Verlassen des Felds.
 *  onSave liefert den vom Server bereinigten Betreff („Re:“ entfernt), den das Feld danach zeigt.
 *  onPending meldet „ungespeichert oder wird gespeichert“; ob gerade gespeichert wird, gilt modulweit (chatForm.ts). */
export function SubjectField({ chatId, title, onSave, onPending }: Readonly<{
  chatId: string; title: string; onSave: (subject: string) => Promise<string | void>; onPending: (pending: boolean) => void;
}>) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [val, setVal] = useState(title);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [errN, setErrN] = useState(0);
  // Nur bei Serverfehlern gibt es „Betreff zurücksetzen“; die Meldung „leerer Betreff“ braucht keinen Knopf (der Fokus ginge verloren)
  const [serverErr, setServerErr] = useState(false);
  const [saved, setSaved] = useState(false);
  const [savedAs, setSavedAs] = useState('');
  // Eingabe geändert und noch nicht gespeichert: dann nicht vom Titel überschreiben und Senden sperren
  const [dirty, setDirty] = useState(false);
  // Speichert gerade eine andere (ausgehängte) Instanz für denselben Chat, bleibt das Feld gesperrt
  const otherSaving = useSubjectBusy(chatId);
  // Antworten eines Speicherns nach dem Unmount ignorieren (Zustand); die Sperre in chatForm.ts endet trotzdem erst mit der Antwort
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // Letzter abgelehnter Wert: beim Verlassen nicht noch einmal senden (nur Enter versucht es erneut)
  const failed = useRef<string | null>(null);
  useEffect(() => { if (!dirty) setVal(title); }, [title]); // eslint-disable-line react-hooks/exhaustive-deps
  const trimmed = val.trim();
  const pending = busy || dirty;
  useEffect(() => { onPending(pending); }, [pending]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onPending(false), []); // eslint-disable-line react-hooks/exhaustive-deps

  // „Gespeichert“ nach kurzer Zeit wieder leeren
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(false), 3000);
    return () => clearTimeout(t);
  }, [saved]);

  const reset = () => { setVal(title); setDirty(false); setErr(''); failed.current = null; };
  const fail = (m: string, server = false) => { setErr(m); setServerErr(server); setErrN((n) => n + 1); };
  const done = (canonical: string | void) => {
    failed.current = null; setSaved(true); setDirty(false);
    setSavedAs(canonical && canonical !== trimmed ? canonical : '');
    if (canonical) setVal(canonical);
  };

  const save = async (viaEnter: boolean) => {
    if (busy || isSubjectBusy(chatId)) return;
    const nothing = nothingToSave(trimmed, title, viaEnter, failed.current);
    if (nothing) {
      if (nothing === 'reset') reset(); else if (nothing === 'clean') setDirty(false); else if (nothing === 'empty') fail(T('Bitte einen Betreff eingeben.'));
      return;
    }
    markSubjectSaving(chatId, true); setBusy(true); setErr(''); setSaved(false);
    try {
      const canonical = await onSave(trimmed);
      if (mounted.current) done(canonical);
    } catch (e: any) {
      if (!mounted.current) return;
      failed.current = trimmed; fail(e.message, true);
      // Fokus nur zurückholen, wenn er ohnehin hier war (Enter); beim Verlassen nicht festhalten
      if (viaEnter) refocus(input.current);
    } finally {
      markSubjectSaving(chatId, false);
      if (mounted.current) setBusy(false);
    }
  };

  const describedBy = err ? `${id}-hint ${id}-err` : `${id}-hint`;

  return (
    <div className="subject-field">
      <label htmlFor={id}>{T('Betreff')}</label>
      <input ref={input} id={id} className="input small" autoComplete="off" maxLength={MAX_SUBJECT} value={val} readOnly={busy || otherSaving}
        aria-busy={busy} aria-invalid={!!err || undefined} aria-describedby={describedBy}
        onChange={(e) => { setVal(e.target.value); setDirty(true); onPending(true); setErr(''); setSaved(false); failed.current = null; }}
        onBlur={() => void save(false)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); void save(true); }
          else if (e.key === 'Escape') { e.stopPropagation(); reset(); }
        }} />
      <span id={`${id}-hint`} className="sr-only">{T('Bis zur ersten Nachricht änderbar. Enter speichert, Escape verwirft.')}</span>
      <span role="status" className="sr-only">{statusText(busy || otherSaving, saved, savedAs)}</span>
      {err && (
        <div key={errN} className="subject-err" role="alert">
          <span id={`${id}-err`}>{err}</span>
          {serverErr && <> <button type="button" className="link-btn" onClick={() => { reset(); input.current?.focus(); }}>{T('Betreff zurücksetzen')}</button></>}
        </div>
      )}
    </div>
  );
}
