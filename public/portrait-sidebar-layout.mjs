export const PORTRAIT_RIGHT_PIN_STORAGE_KEY = 'cs-right-pinned';
export const PORTRAIT_RIGHT_PIN_QUERY = '(min-width: 768px) and (max-width: 1100px) and (orientation: portrait)';

export function isPortraitSidebarEligible({ width, portrait, storyVisible }) {
  return Number.isFinite(width) && width >= 768 && width <= 1100 && Boolean(portrait) && Boolean(storyVisible);
}

export function readPortraitSidebarPreference(storage) {
  try { return storage?.getItem(PORTRAIT_RIGHT_PIN_STORAGE_KEY) === 'true'; }
  catch { return false; }
}

export function writePortraitSidebarPreference(storage, enabled) {
  try {
    storage?.setItem(PORTRAIT_RIGHT_PIN_STORAGE_KEY, String(Boolean(enabled)));
    return Boolean(storage);
  } catch { return false; }
}

function availableStorage(storage) {
  if (storage !== undefined) return storage;
  try { return globalThis.localStorage; }
  catch { return null; }
}

function availableMatchMedia(media) {
  if (typeof media === 'function') return media;
  try { return typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia.bind(globalThis) : null; }
  catch { return null; }
}

export function initPortraitSidebar({ layout, button, rightPanel, storyView, storage, media } = {}) {
  if (!layout || !button || !rightPanel || !storyView) throw new TypeError('layout, button, rightPanel and storyView are required');
  const preferenceStorage = availableStorage(storage);
  const matchMedia = availableMatchMedia(media);
  let preferred = readPortraitSidebarPreference(preferenceStorage);
  let viewportQuery = null;
  try { viewportQuery = matchMedia?.(PORTRAIT_RIGHT_PIN_QUERY) || null; }
  catch { viewportQuery = null; }

  const storyIsVisible = () => !storyView.classList.contains('hidden');
  const sync = () => {
    const eligible = Boolean(viewportQuery?.matches && storyIsVisible());
    const effective = eligible && preferred;
    layout.dataset.rightPinned = String(effective);
    button.hidden = !eligible;
    button.setAttribute('aria-pressed', String(effective));
    return { eligible, preferred, effective };
  };

  const onToggle = () => {
    preferred = !preferred;
    writePortraitSidebarPreference(preferenceStorage, preferred);
    sync();
  };
  const onMediaChange = () => sync();
  button.addEventListener('click', onToggle);
  if (viewportQuery?.addEventListener) viewportQuery.addEventListener('change', onMediaChange);
  else viewportQuery?.addListener?.(onMediaChange);

  const Observer = storyView.ownerDocument?.defaultView?.MutationObserver || globalThis.MutationObserver;
  const observer = typeof Observer === 'function' ? new Observer(sync) : null;
  observer?.observe(storyView, { attributes: true, attributeFilter: ['class'] });
  sync();

  return {
    sync,
    dispose() {
      button.removeEventListener('click', onToggle);
      if (viewportQuery?.removeEventListener) viewportQuery.removeEventListener('change', onMediaChange);
      else viewportQuery?.removeListener?.(onMediaChange);
      observer?.disconnect();
      layout.dataset.rightPinned = 'false';
      button.hidden = true;
      button.setAttribute('aria-pressed', 'false');
    }
  };
}
