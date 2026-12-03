import type { Account, Chat } from '../api';
import type { Filter } from '../App';
import { NETWORKS, accountTitle, byNetwork, initials, hue } from '../util';
import { Icon } from './Icon';
import { T } from '../i18n';

/** Schmale Leiste links (nur Desktop): Filter nach Konto, Einstellungen */
export function Rail({ filter, setFilter, accounts, chats, onSettings }: {
  filter: Filter; setFilter: (f: Filter) => void; accounts: Account[]; chats: Chat[]; onSettings: () => void;
}) {
  const unread = (id: string) => chats.filter((c) => !c.muted && !c.archived && (id === 'all' || c.accountId === id)).reduce((n, c) => n + c.unread, 0);
  const isAll = !filter.accs.length, all = unread('all');
  // Zahl der Ungelesenen gehört zum zugänglichen Namen, das Abzeichen allein liest der Screenreader nicht vor; ohne Zahl reicht der Tooltip
  const label = (t: string, n: number) => n > 0 ? `${t}, ${n} ${T('Ungelesen')}` : undefined;
  return (
    <nav className="rail" aria-label={T('Messenger')}>
      <button className={`rail-btn ${isAll ? 'on' : ''}`} onClick={() => setFilter({ ...filter, archived: false, accs: [] })} title={T('Alle Chats')} aria-label={label(T('Alle Chats'), all)} aria-pressed={isAll}>
        <Icon name="inbox" />
        {all > 0 && <span className="rail-badge">{all > 99 ? '99+' : all}</span>}
      </button>
      {byNetwork(accounts).map((a) => {
        const n = a.network, on = filter.accs.includes(a.id);
        const bad = a.status.state !== 'connected' && a.status.state !== 'connecting', count = bad ? 0 : unread(a.id);
        const title = bad ? `${accountTitle(a, accounts)} (${T('Verbindung prüfen')})` : accountTitle(a, accounts);
        return (
          <button key={a.id} className={`rail-btn net ${on ? 'on' : ''}`} style={{ '--net': NETWORKS[n].color } as React.CSSProperties} onClick={() => setFilter({ ...filter, archived: false, accs: on ? filter.accs.filter((x) => x !== a.id) : [...filter.accs, a.id] })} title={title} aria-label={label(title, count)} aria-pressed={on}>
            <span className="net-chip" style={{ background: NETWORKS[n].color }} aria-hidden="true">{NETWORKS[n].short}</span>
            {bad && <span className="rail-warn" title={T('Verbindung prüfen')} aria-hidden="true">!</span>}
            {count > 0 && <span className="rail-badge">{count}</span>}
          </button>
        );
      })}
      <div className="rail-spacer" />
      <button className="rail-btn" onClick={onSettings} title={T('Einstellungen')}><Icon name="settings" /></button>
    </nav>
  );
}

export function Avatar({ name, network, size = 48, src }: { name: string; network?: Chat['network']; size?: number; src?: string | null }) {
  const h = hue(name);
  return (
    <span className="avatar" style={{ width: size, height: size, fontSize: size * 0.38, background: `hsl(${h} 55% 88%)`, color: `hsl(${h} 45% 30%)` }}>
      {src ? <img className="avatar-img" src={src} alt="" loading="lazy" decoding="async" /> : initials(name)}
      {network && <span className="avatar-net" style={{ background: NETWORKS[network].color }} title={NETWORKS[network].name} />}
    </span>
  );
}
