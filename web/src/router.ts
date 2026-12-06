import { useEffect, useState } from 'react';

/** A hash router: the path after "#" is the page, so any static host works. */
export const usePath = () => {
  const read = () => (window.location.hash.replace(/^#/, '') || '/').split('?')[0]!;
  const [path, setPath] = useState(read);
  useEffect(() => {
    const on = () => {
      setPath(read());
      document.getElementById('page-title')?.focus();
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return path;
};
export const go = (path: string) => {
  window.location.hash = path;
};
