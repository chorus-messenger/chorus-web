import type { Chat } from '../api';
import { NETWORKS, initials, hue } from '../util';

export function Avatar({ name, network, size = 48, src }: { name: string; network?: Chat['network']; size?: number; src?: string | null }) {
  const h = hue(name);
  return (
    <span className="avatar" style={{ width: size, height: size, fontSize: size * 0.38, background: `hsl(${h} 55% 88%)`, color: `hsl(${h} 45% 30%)` }}>
      {src ? <img className="avatar-img" src={src} alt="" loading="lazy" decoding="async" /> : initials(name)}
      {network && <span className="avatar-net" style={{ background: NETWORKS[network].color }} title={NETWORKS[network].name} />}
    </span>
  );
}
