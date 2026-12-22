import { useSyncExternalStore } from 'react';

// Starlight stores the active theme on <html data-theme>.
function subscribe(onChange) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
}

export function useColorMode() {
  return useSyncExternalStore(subscribe, () => document.documentElement.dataset.theme ?? 'dark');
}
