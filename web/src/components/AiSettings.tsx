import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { api, type AiProvider, type AiSettings, type Voice } from '../api';
import { aiState, useAi, useAiRev } from '../aiState';
import { AI_PROVIDER_IDS, providerCurrentModel, providerHasKey, providerMeta, providerModel, providerReady } from '../aiProviders';
import { Row, Tile } from './SettingsParts';
import { Icon } from './Icon';
import { T } from '../i18n';

type Patch = Record<string, string | null>;
interface Msg { text: string; err: boolean }
type SaveFn = (patch: Patch, ok?: string, bump?: AiProvider) => Promise<boolean>;

/**
 * Speichern mit Statusmeldung, gemeinsam für Hauptseite und Dienstseiten.
 * Die Reihenfolge der Speichervorgänge sorgt `aiState.save` (eine Kette für die ganze App).
 * Ein leerer `ok`-Text meldet Erfolg nicht (die Änderung ist schon sichtbar), Fehler immer.
 */
function useAiSave() {
  const [msg, setMsg] = useState<Msg>({ text: '', err: false });
  const [pending, setPending] = useState(0);
  const save = async (patch: Patch, ok = T('Gespeichert.'), bump?: AiProvider): Promise<boolean> => {
    setPending((n) => n + 1); setMsg({ text: '', err: false });
    try { await aiState.save(patch, bump); setMsg({ text: ok, err: false }); return true; }
    catch (e: any) { setMsg({ text: e.message, err: true }); return false; }
    finally { setPending((n) => n - 1); }
  };
  return { save, msg, setMsg, busy: pending > 0 };
}

/** Statusmeldung: beide Live-Regionen sind immer da, nur der Text wechselt (Fehler als `alert`) */
function Status({ msg, inCard }: { msg: Msg; inCard?: boolean }) {
  const cls = `ai-msg${inCard ? ' in' : ''}`;
  return (<>
    <output className={cls}>{msg.err ? '' : msg.text}</output>
    <p className={`${cls} err`} role="alert">{msg.err ? msg.text : ''}</p>
  </>);
}

/** „Unter <Link> anlegen …“: Link öffnet in neuem Tab (für Screenreader angesagt); vor Satzzeichen kein Leerzeichen */
function KeyLink({ url, host, text }: { url: string; host: string; text: string }) {
  return <>{T('Unter')}{' '}<a href={url} target="_blank" rel="noreferrer">{host}<span className="sr-only"> {T('(öffnet in neuem Tab)')}</span></a>{/^[.,;:]/.test(text) ? '' : ' '}{text}</>;
}

/** Gespeicherter Schlüssel: Status mit „Ersetzen“ und Löschen */
function SavedKey({ label, busy, onReplace, onDelete, replaceRef }: {
  label: string; busy: boolean; onReplace: () => void; onDelete: () => void; replaceRef: React.RefObject<HTMLButtonElement | null>;
}) {
  return (
    <div className="key-saved">
      <span className="key-ok"><Icon name="check" size={16} />{T('Schlüssel gespeichert')}</span>
      <button ref={replaceRef} className="btn small ghost" onClick={onReplace}>{T('Ersetzen')}</button>
      <button className="icon-btn danger" aria-label={T('{0} löschen', label)} disabled={busy} onClick={onDelete}><Icon name="trash" size={18} /></button>
    </div>
  );
}

/** Schlüsselfeld: gespeichert = nur Status mit „Ersetzen“ und Löschen, sonst Eingabe. Der Fokus wandert mit dem ersetzten Element. */
function KeyField({ label, has, placeholder, help, onSave, onDelete, busy }: {
  label: string; has: boolean; placeholder: string; help: ReactNode; onSave: (v: string) => Promise<boolean>; onDelete: () => Promise<boolean>; busy: boolean;
}) {
  const [v, setV] = useState('');
  const [edit, setEdit] = useState(false);
  const helpId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLButtonElement>(null);
  const next = useRef<'input' | 'replace' | null>(null);   // vor der Aktion gesetzt, nach dem Umbau ausgewertet
  useEffect(() => {
    const el = next.current === 'input' ? inputRef.current : next.current === 'replace' ? replaceRef.current : null;
    if (el) { el.focus(); next.current = null; }
  }, [has, edit]);
  const replace = () => { next.current = 'input'; setEdit(true); };
  const remove = async () => { next.current = 'input'; if (!(await onDelete())) { next.current = null; } };
  const save = async () => {
    next.current = 'replace';
    if (await onSave(v.trim())) { setV(''); setEdit(false); } else { next.current = null; }
  };
  const cancel = () => { next.current = 'replace'; setEdit(false); setV(''); };
  if (has && !edit) return <SavedKey label={label} busy={busy} onReplace={replace} onDelete={remove} replaceRef={replaceRef} />;
  return (
    <div className="stack" style={{ gap: 6 }}>
      <label className="field"><span>{label}</span>
        <input ref={inputRef} className="input" type="password" autoComplete="off" aria-describedby={helpId} placeholder={placeholder} value={v} onChange={(e) => setV(e.target.value)} />
      </label>
      <div className="row reflow">
        <button className="btn primary" disabled={!v.trim() || busy} onClick={save}>{T('Speichern')}</button>
        {edit && <button className="btn ghost" onClick={cancel}>{T('Abbrechen')}</button>}
      </div>
      <small id={helpId} className="ai-hint">{help}</small>
    </div>
  );
}

/**
 * Entwurf eines Modellfelds: bleibt beim Speichern fokussiert. Gespeichert wird nur nach einer Eingabe (`dirty`)
 * und nur, wenn der Wert vom zuletzt angeforderten abweicht. Antworten laufender Anfragen verändern Entwurf und
 * `requested` nicht; abgeglichen wird erst, wenn keine mehr aussteht.
 */
function useModelDraft(value: string, onCommit: (v: string) => Promise<boolean>, onEditing?: (editing: boolean) => void) {
  const [draft, setDraft] = useState(value);
  const [settled, setSettled] = useState(0);
  const focused = useRef(false);
  const dirty = useRef(false);
  const requested = useRef(value);   // zuletzt angeforderter (oder bestätigter) Wert
  const inflight = useRef(0);
  useEffect(() => { if (!dirty.current && inflight.current === 0) { setDraft(value); requested.current = value; } }, [value, settled]);
  useEffect(() => () => onEditing?.(false), []);
  const report = () => onEditing?.(focused.current || dirty.current);
  const commit = async () => {
    if (!dirty.current) return;
    dirty.current = false;
    const t = draft.trim();
    if (!t) { setDraft(requested.current); return; }
    if (t === requested.current) return;
    requested.current = t; inflight.current++;
    try { await onCommit(t); }
    finally { inflight.current--; setSettled((n) => n + 1); }
  };
  return {
    draft,
    onChange: (v: string) => { dirty.current = true; setDraft(v); report(); },
    onFocus: () => { focused.current = true; report(); },
    onBlur: () => { focused.current = false; void commit().finally(report); },
    onEnter: () => { void commit().finally(report); },
  };
}

/** Modellfeld als Texteingabe (optional mit `datalist`) */
function ModelInput({ label, value, listId, placeholder, describedBy, onCommit, onEditing }: {
  label: string; value: string; listId?: string; placeholder?: string; describedBy?: string;
  onCommit: (v: string) => Promise<boolean>; onEditing?: (editing: boolean) => void;
}) {
  const d = useModelDraft(value, onCommit, onEditing);
  return (
    <label className="field"><span>{label}</span>
      <input className="input" list={listId} value={d.draft} placeholder={placeholder} aria-describedby={describedBy}
        autoCapitalize="off" autoCorrect="off" spellCheck={false}
        onChange={(e) => d.onChange(e.target.value)} onFocus={d.onFocus} onBlur={d.onBlur}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); d.onEnter(); } }} />
    </label>
  );
}

/** Schalter mit kurzem Namen; die Beschreibung hängt per `aria-describedby` daran */
function Toggle({ title, desc, checked, onChange }: { title: string; desc: string; checked: boolean; onChange: (on: boolean) => void }) {
  const t = useId(), d = useId();
  return (
    <label className="toggle">
      <input type="checkbox" checked={checked} aria-labelledby={t} aria-describedby={d} onChange={(e) => onChange(e.target.checked)} />
      <span><b id={t}>{title}</b><small id={d}>{desc}</small></span>
    </label>
  );
}

/** Karte „Verwenden“: Zustand des Dienstes und Knopf zum Umschalten, der Fokus folgt dem ersetzten Element */
function UseCard({ provider, ai, ready, busy, msg, save }: { provider: AiProvider; ai: AiSettings; ready: boolean; busy: boolean; msg: Msg; save: SaveFn }) {
  const name = providerMeta(provider).name;
  const hintId = useId();
  const activeRef = useRef<HTMLSpanElement>(null);
  const focusActive = useRef(false);
  const active = ai.provider === provider;
  useEffect(() => {
    if (focusActive.current && active && ready) { activeRef.current?.focus(); focusActive.current = false; }
  }, [active, ready]);
  const choose = async () => {
    if (!ready || busy) return;
    focusActive.current = true;
    if (!(await save({ provider }, T('{0} ist jetzt aktiv.', name)))) { focusActive.current = false; }
  };
  const state = (): ReactNode => {
    if (active && ready) return <span ref={activeRef} tabIndex={-1} className="key-ok"><Icon name="check" size={16} />{T('Wird verwendet')}</span>;
    if (active) return <span className="ai-state">{T('Ausgewählt · Schlüssel fehlt')}</span>;
    return (<>
      <button className="btn primary" aria-disabled={!ready || busy} aria-describedby={ready ? undefined : hintId} onClick={choose}>{T('Diesen Dienst verwenden')}</button>
      {!ready && <small id={hintId} className="ai-hint">{T('Zuerst einen Schlüssel eintragen.')}</small>}
    </>);
  };
  return (<>
    <div className="ios-card pad">{state()}<Status msg={msg} inCard /></div>
    {active && !ready && <p className="ios-foot">{T('Dieser Dienst ist ausgewählt, aber noch nicht eingerichtet. Trage einen Schlüssel ein.')}</p>}
  </>);
}

/** ChatGPT: eigener Dienst mit OpenAI-kompatibler Schnittstelle (Ollama, LM Studio …) */
function OwnService({ ai, busy, save }: { ai: AiSettings; busy: boolean; save: SaveFn }) {
  const [adv, setAdv] = useState(!!ai.openaiBase);
  const [base, setBase] = useState(ai.openaiBase);
  const advId = useId(), hintId = useId();
  const store = () => void save({ openaiBase: base }, base ? T('Adresse gespeichert.') : T('Wieder api.openai.com.'), 'openai');
  return (<>
    <button className="link-btn" style={{ justifySelf: 'start', textAlign: 'left' }} aria-expanded={adv} aria-controls={advId} onClick={() => setAdv(!adv)}>{T('Eigener Dienst (Ollama, LM Studio …)')}</button>
    <div id={advId} hidden={!adv} className="stack" style={{ gap: 6 }}>
      <label className="field"><span>{T('Adresse des eigenen Dienstes')}</span>
        <input className="input" aria-describedby={hintId} value={base} onChange={(e) => setBase(e.target.value)} placeholder="http://192.168.1.10:11434/v1" inputMode="url" autoCapitalize="off" />
      </label>
      <div className="row reflow">
        <button className="btn" disabled={busy || base === ai.openaiBase} onClick={store}>{T('Speichern')}</button>
      </div>
      <small id={hintId} className="ai-hint">{T('Leer lassen für OpenAI. Jeder Dienst mit OpenAI-kompatibler Schnittstelle (…/v1/chat/completions) geht, auch lokal ohne Schlüssel. Kleine lokale Modelle liefern schwächere Ergebnisse.')}</small>
    </div>
  </>);
}

/** Karte „Zugang“: Schlüssel und bei ChatGPT der eigene Dienst */
function AccessCard({ provider, ai, ready, busy, save }: { provider: AiProvider; ai: AiSettings; ready: boolean; busy: boolean; save: SaveFn }) {
  const meta = providerMeta(provider);
  const customBase = provider === 'openai' && !!ai.openaiBase;
  // Neu laden, wenn der Dienst schon bereit war (sonst lädt schon der Wechsel von `ready`); ChatGPT mit eigener Adresse bleibt nach dem Löschen bereit
  const bumpOnSave = ready ? provider : undefined;
  const bumpOnDelete = customBase ? provider : undefined;
  return (<>
    <h3 className="ios-caption">{T('Zugang')}</h3>
    <div className="ios-card pad">
      <KeyField label={T('{0}-API-Schlüssel', meta.name)} has={providerHasKey(ai, provider)}
        placeholder={customBase ? T('Schlüssel (falls nötig)') : meta.keyPlaceholder} busy={busy}
        help={<KeyLink url={meta.keyUrl} host={meta.keyHost} text={meta.keyHelp} />}
        onSave={(v) => save({ [meta.keyField]: v }, T('{0}-Schlüssel gespeichert.', meta.name), bumpOnSave)}
        onDelete={() => save({ [meta.keyField]: null }, T('{0}-Schlüssel gelöscht.', meta.name), bumpOnDelete)} />
      {provider === 'openai' && <OwnService ai={ai} busy={busy} save={save} />}
    </div>
  </>);
}

/** Modellliste des Dienstes; lädt bei Wechsel des Dienstes, der Bereitschaft, der Adresse oder des Schlüssels neu, veraltete Antworten werden verworfen */
function useModelList(provider: AiProvider, ready: boolean, base: string) {
  const rev = useAiRev(provider);
  const [list, setList] = useState<string[] | null>(null);
  const [error, setError] = useState('');
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    setError('');
    if (provider === 'anthropic' || !ready) { setList(null); return; }   // sonst bleibt die alte Liste bis die neue da ist
    let stale = false;
    api.ai.models(provider).then((l) => { if (!stale) setList(l); }).catch((e: Error) => { if (!stale) { setList([]); setError(e.message); } });
    return () => { stale = true; };
  }, [provider, ready, base, rev, reloads]);
  return { list, error, reload: () => setReloads((n) => n + 1) };
}

/** Auswahlfeld für das Modell; leere Auswahl wird angeboten, wenn noch keines gesetzt ist */
function ModelSelect({ value, options, onPick }: { value: string; options: { id: string; label: string }[]; onPick: (v: string) => void }) {
  return (
    <label className="field"><span>{T('Modell')}</span>
      <select className="input" value={value} onChange={(e) => onPick(e.target.value)}>
        {!value && <option value="">{T('– Modell wählen –')}</option>}
        {options.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
      </select>
    </label>
  );
}

/** Das passende Modellfeld je Dienst: Claude Auswahl, OpenRouter durchsuchbares Feld, sonst Auswahl oder Textfeld */
function ModelControl({ provider, ai, list, setModel }: { provider: AiProvider; ai: AiSettings; list: string[] | null; setModel: (v: string) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false);   // Nutzer tippt: nicht auf die Auswahl umschalten
  const hintId = useId(), listId = useId();
  const current = providerCurrentModel(ai, provider);
  const pick = (v: string) => void setModel(v);
  if (provider === 'anthropic') return <ModelSelect value={ai.model} options={ai.models} onPick={pick} />;
  if (provider === 'openrouter') return (<>
    <ModelInput label={T('Modell')} value={current} listId={listId} describedBy={hintId} onCommit={setModel} onEditing={setEditing}
      placeholder={list ? T('z. B. anthropic/claude-sonnet-4.5') : T('Lade Modelle …')} />
    <datalist id={listId}>{list?.map((m) => <option key={m} value={m} />)}</datalist>
    <small id={hintId} className="ai-hint">{T('Tippen zum Suchen, z. B. anthropic/… Zum Durchsehen aller Modelle den Inhalt des Felds löschen.')}</small>
  </>);
  if (list?.length && !editing) {
    const ids = current && !list.includes(current) ? [current, ...list] : list;
    return <ModelSelect value={current} options={ids.map((id) => ({ id, label: id }))} onPick={pick} />;
  }
  const example = provider === 'openai' ? T('z. B. gpt-5-mini') : T('z. B. mistral-small-latest');
  return <ModelInput label={T('Modell')} value={current} onCommit={setModel} onEditing={setEditing} placeholder={list ? example : T('Lade Modelle …')} />;
}

/** Karte „Modell“ mit Fehler beim Laden der Liste und „Erneut laden“ */
function ModelCard({ provider, ai, ready, save }: { provider: AiProvider; ai: AiSettings; ready: boolean; save: SaveFn }) {
  const { list, error, reload } = useModelList(provider, ready, ai.openaiBase);
  const meta = providerMeta(provider);
  const setModel = (v: string) => save({ [meta.modelField]: v }, '');
  return (<>
    <h3 className="ios-caption">{T('Modell')}</h3>
    <div className="ios-card pad">
      <ModelControl provider={provider} ai={ai} list={list} setModel={setModel} />
      {error && <div className="stack" style={{ gap: 6 }}><p className="ai-msg in err" role="alert">{error}</p><button className="btn small ghost" onClick={reload}>{T('Erneut laden')}</button></div>}
    </div>
  </>);
}

/** Einstellungen → KI-Assistent → Dienst */
export function AiProviderPage({ provider }: { provider: AiProvider }) {
  const ai = useAi();
  const { save, msg, busy } = useAiSave();
  if (!ai) return <p className="muted">{T('Lade …')}</p>;
  const ready = providerReady(ai, provider);
  return (<>
    <UseCard provider={provider} ai={ai} ready={ready} busy={busy} msg={msg} save={save} />
    <AccessCard provider={provider} ai={ai} ready={ready} busy={busy} save={save} />
    {(provider === 'anthropic' || ready) && <ModelCard provider={provider} ai={ai} ready={ready} save={save} />}
  </>);
}

/** Zustandstext einer Dienstzeile */
function providerStateText(ai: AiSettings, id: AiProvider): string {
  const active = ai.provider === id;
  if (providerReady(ai, id)) return `${active ? T('Aktiv') : T('Eingerichtet')} · ${providerModel(ai, id)}`;
  return active ? T('Aktiv · nicht eingerichtet') : T('Nicht eingerichtet');
}

function StatusCard({ ai }: { ai: AiSettings }) {
  const on = ai.features.text;
  return (
    <div className="ios-card ai-status">
      <span className={`sync-dot${on ? ' ok' : ''}`}><Icon name="sparkle" size={18} /></span>
      <span className="sync-text">
        <b>{on ? T('{0} ist bereit', providerMeta(ai.provider).name) : T('KI ist noch nicht eingerichtet')}</b>
        <small>{on ? providerModel(ai, ai.provider) : T('Wähle unten einen Dienst und trage einen Schlüssel ein.')}</small>
      </span>
    </div>
  );
}

function ProviderList({ ai, onOpen }: { ai: AiSettings; onOpen: (p: AiProvider) => void }) {
  return (<>
    <h3 className="ios-caption">{T('Texte · Zusammenfassen, Vorschläge, Übersetzen, Autobot')}</h3>
    <div className="ios-card">
      {AI_PROVIDER_IDS.map((id) => {
        const p = providerMeta(id);
        return <Row key={id} id={`ai-row-${id}`} tile={<Tile color={p.color} letter={p.letter} />} title={p.name} sub={<span className="ai-state">{providerStateText(ai, id)}</span>}
          onClick={() => onOpen(id)} value={ai.provider === id ? <Icon name="check" size={18} /> : undefined} />;
      })}
    </div>
    <p className="ios-foot">{T('Tippe auf einen Dienst, um Schlüssel und Modell einzutragen. Verwendet wird der Dienst mit dem Haken.')}</p>
  </>);
}

/** Stimmenauswahl mit Probehören */
function VoiceField({ ai, voices, onPick }: { ai: AiSettings; voices: Voice[] | null; onPick: (id: string) => void }) {
  const cur = voices?.find((v) => v.id === ai.voiceId);
  const preview = cur?.previewUrl;
  return (
    <div className="field">
      <label className="fl" htmlFor="ai-voice">{T('Stimme für Sprachantworten')}</label>
      <span className="row reflow">
        <select id="ai-voice" className="input" value={ai.voiceId} onChange={(e) => onPick(e.target.value)} disabled={!voices}>
          <option value="">{voices ? T('– Stimme wählen –') : T('Lade Stimmen …')}</option>
          {voices?.map((v) => <option key={v.id} value={v.id}>{v.name}{v.category === 'cloned' ? T(' (eigene)') : ''}</option>)}
          {ai.voiceId && voices && !cur && <option value={ai.voiceId}>{ai.voiceName || ai.voiceId}</option>}
        </select>
        {preview && <button className="icon-btn" aria-label={T('Probe hören')} onClick={() => new Audio(preview).play().catch(() => {})}><Icon name="play" size={18} /></button>}
      </span>
    </div>
  );
}

function ElevenSection({ ai, busy, save, setMsg }: { ai: AiSettings; busy: boolean; save: SaveFn; setMsg: (m: Msg) => void }) {
  const [voices, setVoices] = useState<Voice[] | null>(null);
  const loadVoices = async () => { try { setVoices(await api.ai.voices()); } catch (e: any) { setVoices([]); setMsg({ text: e.message, err: true }); } };
  useEffect(() => { if (ai.hasElevenKey && !voices) void loadVoices(); }, [ai.hasElevenKey]);
  const pick = (id: string) => {
    const v = voices?.find((x) => x.id === id);
    void save({ voiceId: id, voiceName: v?.name ?? '' }, v ? T('Stimme „{0}“ gewählt.', v.name) : T('Stimme entfernt.'));
  };
  const saveKey = async (v: string) => {
    const ok = await save({ elevenKey: v }, T('ElevenLabs-Schlüssel gespeichert.'));
    if (ok) { setVoices(null); void loadVoices(); }
    return ok;
  };
  const deleteKey = () => { setVoices(null); return save({ elevenKey: null, voiceId: null, voiceName: null }, T('ElevenLabs-Schlüssel gelöscht.')); };
  return (<>
    <h3 className="ios-caption">{T('Sprache · ElevenLabs')}</h3>
    <div className="ios-card pad">
      <small className="muted">{T('Sprachnachrichten in Text umwandeln, Diktieren und Antworten in deiner eigenen Stimme.')}</small>
      <KeyField label={T('ElevenLabs-API-Schlüssel')} has={ai.hasElevenKey} placeholder={T('ElevenLabs-API-Schlüssel')} busy={busy}
        help={<KeyLink url="https://elevenlabs.io/app/settings/api-keys" host={T('elevenlabs.io')} text={T('anlegen, mit Rechten für Sprache-zu-Text, Text-zu-Sprache und Stimmen lesen. Deine Stimme legst du dort unter „Voices“ an.')} />}
        onSave={saveKey} onDelete={deleteKey} />
      {ai.hasElevenKey && <VoiceField ai={ai} voices={voices} onPick={pick} />}
    </div>
  </>);
}

function ChatSection({ ai, save }: { ai: AiSettings; save: SaveFn }) {
  const set = (key: string) => (on: boolean) => void save({ [key]: on ? 'on' : 'off' }, '');
  return (<>
    <h3 className="ios-caption">{T('Im Chat')}</h3>
    <div className="ios-card pad">
      <Toggle title={T('Antwortvorschläge')} desc={T('Drei kurze Antworten über dem Eingabefeld, wenn eine neue Nachricht kommt (nur in Chats mit KI-Freigabe). Aus: keine Vorschläge und keine Anfrage an die KI.')} checked={ai.quickReplies} onChange={set('quickReplies')} />
      <Toggle title={T('Was hab ich verpasst?')} desc={T('Bei vielen neuen Nachrichten oben im Chat ein Knopf, der sie in ein bis drei Sätzen zusammenfasst. Die KI läuft erst beim Antippen.')} checked={ai.catchUp !== false} onChange={set('catchUp')} />
      <Toggle title={T('Termine, Aufgaben, Einkäufe')} desc={T('Kleiner Hinweis unter Nachrichten, die nach Termin, Aufgabe oder Einkauf aussehen. Das erkennt Chorus selbst, ohne KI; erst ein Tipp schickt die eine Nachricht an die KI. Per Langdruck geht es immer.')} checked={ai.detectHints !== false} onChange={set('detectHints')} />
    </div>
  </>);
}

function PrivacySection({ setMsg }: { setMsg: (m: Msg) => void }) {
  const [searchAll, setSearchAll] = useState<boolean | null>(null);
  useEffect(() => { api.aiSearchScope().then((r) => setSearchAll(r.all)).catch(() => {}); }, []);
  if (searchAll === null) return null;
  const change = async (v: boolean) => {
    setSearchAll(v);
    try { await api.setAiSearchScope(v); } catch (e: any) { setSearchAll(!v); setMsg({ text: e.message, err: true }); }
  };
  return (<>
    <h3 className="ios-caption">{T('Datenschutz')}</h3>
    <div className="ios-card pad">
      <Toggle title={T('KI-Suche in allen Chats')} desc={T('Aus: Die KI durchsucht nur Chats, in denen du sie erlaubt hast. An: alle Chats. Übertragen werden nur die Nachrichten, die zu deiner Frage passen.')} checked={searchAll} onChange={change} />
    </div>
  </>);
}

/** Einstellungen → KI-Assistent */
export function AiSettingsSection({ onOpen }: { onOpen: (p: AiProvider) => void }) {
  const ai = useAi();
  const { save, msg, setMsg, busy } = useAiSave();
  if (!ai) return <p className="muted">{T('Lade …')}</p>;
  return (<>
    <StatusCard ai={ai} />
    <p className="ios-foot" style={{ marginTop: -18 }}>{T('Die KI ist freiwillig. Ein Chat wird nur übertragen, wenn du die KI dort erlaubt hast. Schlüssel liegen verschlüsselt in deinem Tresor.')}</p>
    <Status msg={msg} />
    <ProviderList ai={ai} onOpen={onOpen} />
    <ElevenSection ai={ai} busy={busy} save={save} setMsg={setMsg} />
    {ai.features.text && <ChatSection ai={ai} save={save} />}
    {ai.features.text && <PrivacySection setMsg={setMsg} />}
  </>);
}
