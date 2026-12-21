import { Icon } from './Icon';
import { T } from '../i18n';

export type Tab = 'chats' | 'today' | 'mine';

/** Tableiste unten am Handy (wie Photon und Intersphere): Chats, Heute, Meins, Einstellungen */
export function TabBar({ tab, unread, onTab }: { tab: Tab | 'settings'; unread: number; onTab: (t: Tab | 'settings') => void }) {
  const items: { id: Tab | 'settings'; icon: string; label: string }[] = [
    { id: 'chats', icon: 'chat', label: T('Chats') },
    { id: 'today', icon: 'home', label: T('Heute') },
    { id: 'mine', icon: 'star', label: T('Meins') },
    { id: 'settings', icon: 'settings', label: T('Einstellungen') },
  ];
  return (
    <nav className="tabbar" aria-label={T('Bereiche')}>
      {items.map((it) => (
        <button key={it.id} className={`tab-btn${tab === it.id ? ' on' : ''}`} onClick={() => onTab(it.id)} aria-current={tab === it.id ? 'page' : undefined}>
          <span className="tab-ic">
            <Icon name={it.icon} size={24} />
            {it.id === 'chats' && unread > 0 && <span className="tab-badge">{unread > 99 ? '99+' : unread}</span>}
          </span>
          <span className="tab-label">{it.label}</span>
        </button>
      ))}
    </nav>
  );
}
