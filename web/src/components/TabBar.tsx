import { Icon } from './Icon';
import { NavIcon } from './NavLayoutPage';
import type { NavLayout, PageKey } from '../navLayout';
import { T } from '../i18n';

export type Tab = 'chats' | 'today' | 'mine';

/** Tableiste unten am Handy (wie Photon): die ersten vier Bereiche aus Einstellungen → Seitenleiste & Tableiste, dazu „Mehr“ */
export function TabBar({ layout, current, unread, onTab }: { layout: NavLayout; current: PageKey | 'more'; unread: number; onTab: (t: PageKey | 'more') => void }) {
  return (
    <nav className="tabbar" aria-label={T('Bereiche')}>
      {layout.tabs.map((it) => (
        <button key={it.key} className={`tab-btn${current === it.key ? ' on' : ''}`} onClick={() => onTab(it.key)} aria-current={current === it.key ? 'page' : undefined}>
          <span className="tab-ic">
            <NavIcon e={it} size={24} />
            {it.key === 'chats' && unread > 0 && <span className="tab-badge">{unread > 99 ? '99+' : unread}</span>}
          </span>
          <span className="tab-label">{it.label}</span>
        </button>
      ))}
      <button className={`tab-btn${current === 'more' ? ' on' : ''}`} onClick={() => onTab('more')} aria-current={current === 'more' ? 'page' : undefined}>
        <span className="tab-ic"><Icon name="more" size={24} /></span>
        <span className="tab-label">{T('Mehr')}</span>
      </button>
    </nav>
  );
}
