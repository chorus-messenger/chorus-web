import { useEffect, useState } from 'react';
import { api, type Birthday } from '../api';
import { Icon } from './Icon';
import { T, locale } from '../i18n';

/** Geburtstage aus dem Adressbuch (Idee 13). Einmal je App-Start geladen. */
let cache: Promise<Birthday[]> | null = null;
export function useBirthdays(days = 30): Birthday[] {
  const [list, setList] = useState<Birthday[]>([]);
  useEffect(() => {
    let off = false;
    (cache ??= api.birthdays(30).catch(() => { cache = null; return []; })).then((r) => { if (!off) setList(r.filter((b) => b.inDays <= days)); });
    return () => { off = true; };
  }, [days]);
  return list;
}

export const bdayWhen = (b: Birthday) => b.inDays === 0 ? T('heute') : b.inDays === 1 ? T('morgen')
  : new Date(2000, Number(b.date.slice(0, 2)) - 1, Number(b.date.slice(3))).toLocaleDateString(locale, { day: 'numeric', month: 'long' });

const firstName = (n: string) => n.split(/\s+/)[0];
export const greeting = (b: Birthday) => T('Alles Gute zum Geburtstag, {0}! 🎉', firstName(b.name));

const SEEN = 'inbox:bdaySeen';
const today = () => new Date().toISOString().slice(0, 10);

/** Karte oben in der Chatliste: heute und morgen Geburtstag */
export function BirthdayCard({ onCongrats }: { onCongrats: (b: Birthday) => void }) {
  const list = useBirthdays(1);
  const [seen, setSeen] = useState(() => localStorage.getItem(SEEN) === today());
  if (seen || !list.length) return null;
  const done = () => { localStorage.setItem(SEEN, today()); setSeen(true); };
  return (
    <div className="bday-card" role="note">
      <span className="bday-ico">🎂</span>
      <div className="bday-list">
        {list.slice(0, 3).map((b) => (
          <div key={b.name} className="bday-row">
            <span><b>{b.name}</b> {T('hat {0} Geburtstag', bdayWhen(b))}{b.age ? ` (${b.age})` : ''}</span>
            {b.chatId && b.inDays === 0 && <button className="btn small primary" onClick={() => onCongrats(b)}>{T('Gratulieren')}</button>}
          </div>
        ))}
      </div>
      <button className="icon-btn small" onClick={done} aria-label={T('Ausblenden')}><Icon name="close" size={14} /></button>
    </div>
  );
}
