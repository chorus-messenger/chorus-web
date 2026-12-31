import { useEffect, useState } from 'react';
import { api, type AwayState } from '../api';
import { useAi } from '../aiState';
import { T } from '../i18n';

/** Vorlagen zum schnellen Ausfüllen */
const PRESETS: { label: string; which: string; how: string; windowH: number; groups: boolean; delayMin: number; delayMax: number }[] = [
  { label: T('Neujahr'), windowH: 6, groups: true, delayMin: 5, delayMax: 30,
    which: T('Nur reine Neujahrsgrüße und Glückwünsche zum neuen Jahr. Nicht antworten, wenn zusätzlich eine Frage oder etwas anderes drinsteht.'),
    how: T('Herzlich bedanken und ebenfalls ein frohes neues Jahr wünschen, kurz und persönlich, gern mit einem passenden Emoji.') },
  { label: T('Urlaub'), windowH: 24, groups: false, delayMin: 2, delayMax: 2,
    which: T('Jede Nachricht, die eine Antwort von mir erwartet.'),
    how: T('Freundlich sagen, dass ich gerade im Urlaub bin und mich danach melde.') },
];

/** datetime-local ↔ ms (lokale Zeit des Geräts) */
const toLocal = (ms: number | null) => { if (!ms) return ''; const d = new Date(ms); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
const DT = { width: '100%', minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', appearance: 'none', WebkitAppearance: 'none', textAlign: 'left' } as const;
const fromLocal = (v: string) => (v ? new Date(v).getTime() : null);

/** Einstellungen → Abwesenheit */
export function AwaySection() {
  const ai = useAi();
  const [s, setS] = useState<AwayState | null>(null);
  const [msg, setMsg] = useState('');
  const [dirty, setDirty] = useState(false);
  useEffect(() => { api.ai.away().then(setS).catch((e) => setMsg(e.message)); }, []);
  if (!s) return <div className="ios-card pad"><small className="muted">{msg || T('Lädt …')}</small></div>;
  const edit = (p: Partial<AwayState>) => { setS({ ...s, ...p }); setDirty(true); setMsg(''); };
  const save = async (p: Partial<AwayState> = {}) => {
    try {
      const n = await api.ai.setAway({ on: s.on, from: s.from, until: s.until, windowH: s.windowH, which: s.which, how: s.how, groups: s.groups, delayMin: s.delayMin, delayMax: s.delayMax, ...p });
      setS(n); setDirty(false); setMsg(T('Gespeichert.'));
    } catch (e: any) { setMsg(e.message); }
  };
  const noKey = !!ai && !ai.features.text;
  const fmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });

  return (<>
    <div className="ios-card">
      <label className="ios-row toggle-row">
        <span className="ios-row-main">
          <span className="ios-row-text">
            <span className="ios-title">{T('Automatisch antworten')}</span>
            <small>{s.on ? (s.active ? T('Aktiv') : T('Wartet auf den Zeitraum')) : T('Aus')}</small>
          </span>
          <input type="checkbox" className="switch" checked={s.on} disabled={noKey && !s.on} onChange={(e) => void save({ on: e.target.checked })} />
        </span>
      </label>
    </div>
    {noKey && <p className="ios-foot">{T('Dafür braucht es einen KI-Anbieter unter KI-Assistent.')}</p>}

    <p className="ios-caption">{T('Vorlage')}</p>
    <div className="row" style={{ gap: 8, flexWrap: 'wrap', padding: '0 4px 8px' }}>
      {PRESETS.map((p) => <button key={p.label} className="btn small ghost" onClick={() => edit({ which: p.which, how: p.how, windowH: p.windowH, groups: p.groups, delayMin: p.delayMin, delayMax: p.delayMax })}>{p.label}</button>)}
    </div>

    <div className="ios-card pad stack" style={{ gap: 12 }}>
      <label className="field"><span>{T('Auf welche Nachrichten?')}</span>
        <textarea className="input" rows={3} value={s.which} placeholder={T('z. B. Nur Neujahrsgrüße, nicht wenn eine Frage drinsteht')} onChange={(e) => edit({ which: e.target.value })} /></label>
      <label className="field"><span>{T('Wie antworten?')}</span>
        <textarea className="input" rows={3} value={s.how} placeholder={T('z. B. Bedanken und auch ein frohes neues Jahr wünschen')} onChange={(e) => edit({ how: e.target.value })} /></label>
      <label className="field"><span>{T('Nur lesen: Nachrichten der letzten')}</span>
        <select className="input" value={s.windowH} onChange={(e) => edit({ windowH: Number(e.target.value) })}>
          {[1, 6, 24, 72].map((h) => <option key={h} value={h}>{h === 1 ? T('1 Stunde') : T('{0} Stunden', h)}</option>)}
        </select></label>
      {/* iOS gibt datetime-local eine feste Mindestbreite: ohne appearance und min-width ragt es aus dem Bildschirm */}
      <label className="field" style={{ minWidth: 0 }}><span>{T('Von (leer = sofort)')}</span>
        <input className="input" style={DT} type="datetime-local" value={toLocal(s.from)} onChange={(e) => edit({ from: fromLocal(e.target.value) })} /></label>
      <label className="field" style={{ minWidth: 0 }}><span>{T('Bis (leer = bis zum Ausschalten)')}</span>
        <input className="input" style={DT} type="datetime-local" value={toLocal(s.until)} onChange={(e) => edit({ until: fromLocal(e.target.value) })} /></label>
      <div className="field"><span>{T('Antworten nach')}</span>
        <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <select className="input" style={{ width: 'auto' }} value={s.delayMin === s.delayMax ? 'fix' : 'rnd'}
            onChange={(e) => edit(e.target.value === 'fix' ? { delayMax: s.delayMin } : { delayMax: Math.max(s.delayMax, s.delayMin + 5) })}>
            <option value="fix">{T('genau')}</option><option value="rnd">{T('zufällig zwischen')}</option>
          </select>
          <input className="input" type="number" min={0} max={720} style={{ width: 80 }} value={s.delayMin}
            onChange={(e) => { const v = Math.max(0, Number(e.target.value) || 0); edit(s.delayMin === s.delayMax ? { delayMin: v, delayMax: v } : { delayMin: v }); }} />
          {s.delayMin !== s.delayMax && <><span>{T('und')}</span>
            <input className="input" type="number" min={0} max={720} style={{ width: 80 }} value={s.delayMax} onChange={(e) => edit({ delayMax: Math.max(0, Number(e.target.value) || 0) })} /></>}
          <span>{T('Minuten')}</span>
        </div>
      </div>
      <label className="row" style={{ gap: 10, alignItems: 'center' }}>
        <input type="checkbox" className="switch" checked={s.groups} onChange={(e) => edit({ groups: e.target.checked })} />
        <span>{T('Auch in Gruppen (eine Antwort pro Gruppe)')}</span>
      </label>
      <div className="row" style={{ gap: 8, alignItems: 'center' }}>
        <button className="btn primary" disabled={!dirty} onClick={() => void save()}>{T('Speichern')}</button>
        {msg && <small className="muted">{msg}</small>}
      </div>
    </div>
    <p className="ios-foot">{T('Jeder Chat bekommt höchstens eine Antwort, solange die Abwesenheit an ist. Hast du dort schon selbst geschrieben, passiert nichts. Die KI sieht nur die Nachrichten aus dem Lesefenster, höchstens 10 je Chat. Die Wartezeit zählt im Einzelchat ab der letzten Nachricht, in Gruppen ab der ersten. Stumme und archivierte Chats, Kanäle, E-Mail und Chats mit eigenem Autobot werden übersprungen.')}</p>

    {!!s.log?.length && <>
      <p className="ios-caption">{T('Automatisch beantwortet')}</p>
      <div className="ios-card">
        {s.log.map((l) => (
          <div key={l.chatId + l.ts} className="ios-row" style={{ cursor: 'default' }}>
            <span className="ios-row-main"><span className="ios-row-text"><span className="ios-title">{l.title}</span><small>{fmt.format(l.ts)} · {l.text}</small></span></span>
          </div>
        ))}
      </div>
    </>}
  </>);
}
