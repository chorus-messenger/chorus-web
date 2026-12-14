import { useEffect, useState } from 'react';

/** Reagiert auf eine Media-Query (z. B. breiter Bildschirm) */
export function useMedia(q: string): boolean {
  const [on, setOn] = useState(() => typeof matchMedia !== 'undefined' && matchMedia(q).matches);
  useEffect(() => {
    const mq = matchMedia(q);
    const h = () => setOn(mq.matches);
    mq.addEventListener('change', h); h();
    return () => mq.removeEventListener('change', h);
  }, [q]);
  return on;
}
