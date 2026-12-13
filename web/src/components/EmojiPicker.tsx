import { useEffect, useMemo, useState } from 'react';
import { lang, T } from '../i18n';

const RECENT_KEY = 'inbox:recent-emoji';
const TONE_KEY = 'inbox:emoji-tone';

/** Ohne Variation Selector vergleichen (Telegram schickt „❤“, wir zeigen „❤️“) */
export const sameEmoji = (a: string, b: string) => a.replace(/️/g, '') === b.replace(/️/g, '');
/** Einzelne Zeichen aus dem BMP (z. B. „❤“) als Emoji darstellen */
export const showEmoji = (e: string) => /^[ -㌀]$/.test(e) ? e + '️' : e;

/** [Emoji, Suchwörter deutsch, Suchwörter englisch, Hautfarben 1–5?] – erzeugt von web/scripts/emoji-data.cjs */
type Item = [string, string, string, string[]?];
type Data = { groups: { key: string; de: string; en: string; items: Item[] }[] };

// Vollständige Unicode-Liste erst beim ersten Öffnen laden (eigener Chunk, ca. 75 kB gzip)
let dataP: Promise<Data> | null = null;
let data: Data | null = null;
const loadData = () => (dataP ??= import('../emojiData.json').then((m) => (data = m.default as unknown as Data)));

const GROUP_ICON: Record<string, string> = {
  'smileys-emotion': '😀', 'people-body': '👋', 'animals-nature': '🐻', 'food-drink': '🍔', 'travel-places': '✈️',
  activities: '⚽', objects: '💡', symbols: '❤️', flags: '🏳️',
};
const TONES = ['✋', '✋🏻', '✋🏼', '✋🏽', '✋🏾', '✋🏿'];
const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/** only: nur diese Emojis anbieten (z. B. erlaubte Telegram-Reaktionen) */
export function EmojiPicker({ onPick, only }: { onPick: (e: string) => void; only?: string[] }) {
  const [tab, setTab] = useState(0);
  const [loaded, setLoaded] = useState<Data | null>(data);
  const [q, setQ] = useState('');
  const [tone, setTone] = useState(() => Number(localStorage.getItem(TONE_KEY)) || 0);
  const [toneOpen, setToneOpen] = useState(false);
  const recent: string[] = useMemo(() => { try { return JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]').map(showEmoji); } catch { return []; } }, []);

  useEffect(() => { if (!only && !loaded) loadData().then(setLoaded).catch(() => {}); }, [only, loaded]);

  const withTone = (it: Item) => (tone && it[3] ? it[3][tone - 1] : it[0]);
  const groups = useMemo(() => {
    if (only) return [{ icon: only[0] ? showEmoji(only[0]) : '🙂', name: T('In diesem Chat möglich'), list: only.map(showEmoji) }];
    const g = (loaded?.groups ?? []).map((x) => ({ icon: GROUP_ICON[x.key] ?? x.items[0]?.[0], name: lang === 'de' ? x.de : x.en, list: x.items.map(withTone) }));
    return recent.length ? [{ icon: '🕘', name: T('Zuletzt'), list: recent }, ...g] : g;
  }, [recent, only, loaded, tone]);

  const results = useMemo(() => {
    const s = norm(q.trim());
    if (!s || !loaded) return null;
    const terms = s.split(/\s+/);
    const out: string[] = [];
    for (const g of loaded.groups) for (const it of g.items) {
      const hay = norm(it[1] + ' ' + it[2]);
      if (terms.every((t) => hay.includes(t))) out.push(withTone(it));
      if (out.length >= 240) return out;
    }
    return out;
  }, [q, loaded, tone]);

  const pick = (e: string) => {
    const next = [e, ...recent.filter((x) => x !== e)].slice(0, 32);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    onPick(e);
  };
  const chooseTone = (i: number) => { setTone(i); setToneOpen(false); localStorage.setItem(TONE_KEY, String(i)); };
  const cur = groups[Math.min(tab, groups.length - 1)];
  const list = results ?? cur?.list ?? [];

  return (
    // Tippen auf Emojis soll den Fokus (Tastatur) im Textfeld lassen – nur das Suchfeld darf ihn bekommen
    <div className="emoji-picker" onMouseDown={(e) => { if (!(e.target instanceof HTMLInputElement)) e.preventDefault(); }}>
      {!only && <div className="emoji-search">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={T('Emoji suchen')} enterKeyHint="search" autoComplete="off" autoCorrect="off" spellCheck={false} />
        <button className="emoji-tone-btn" onClick={() => setToneOpen((v) => !v)} title={T('Hautfarbe')} aria-label={T('Hautfarbe')}>{TONES[tone]}</button>
        {toneOpen && <div className="emoji-tones">{TONES.map((t, i) => <button key={i} className={i === tone ? 'on' : ''} onClick={() => chooseTone(i)}>{t}</button>)}</div>}
      </div>}
      {!results && groups.length > 1 && <div className="emoji-tabs">
        {groups.map((g, i) => (
          <button key={g.name} className={g === cur ? 'on' : ''} onClick={() => setTab(i)} title={g.name}>{g.icon}</button>
        ))}
      </div>}
      <div className="emoji-title">{results ? (results.length ? T('Suchergebnisse') : T('Nichts gefunden')) : cur?.name ?? T('Lädt …')}</div>
      <div className="emoji-grid" key={results ? 'q' : cur?.name}>
        {list.map((e, i) => <button key={i} onClick={() => pick(e)}>{e}</button>)}
      </div>
    </div>
  );
}
