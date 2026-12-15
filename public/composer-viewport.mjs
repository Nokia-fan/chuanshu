// Android browsers may resize only the visual viewport, resize both viewports,
// or pan the visual viewport over the page. Read the actual visible rectangle
// once per frame. Never keep a keyboard inset in storage or add it to 100dvh.
const composers = '#story-action, #story-assistant-input, #chat-input';

export function installComposerViewport() {
  const root = document.documentElement;
  const mobile = matchMedia('(any-pointer: coarse), (max-width: 860px)');
  const viewport = window.visualViewport;
  const keyboard = navigator.virtualKeyboard;
  let baseline = window.innerHeight;
  let width = window.innerWidth;
  let frame = 0, settle = 0, finalCheck = 0;
  let suspended = false;
  let clearPan = false;

  function reset() {
    if (!root.hasAttribute('data-composer-viewport') && !clearPan) return;
    root.removeAttribute('data-composer-viewport');
    root.style.removeProperty('--composer-height');
    root.style.removeProperty('--composer-top');
    root.style.removeProperty('--composer-page-top');
    // WebViews sometimes leave the document panned after dismissing the IME.
    // The reader, transcript, and inspector have their own scroll containers.
    if (window.scrollY && (!viewport || viewport.scale === 1) &&
        (document.activeElement === document.body || document.activeElement?.matches(composers) ||
          document.activeElement?.closest('#story-controls,#story-assistant-form,#chat-form'))) {
      window.scrollTo(0, 0);
    }
  }

  function sync() {
    frame = 0;
    const input = document.activeElement;
    const layout = window.innerHeight;
    const rect = keyboard?.boundingRect;
    // Safari can both pan the document and shrink innerHeight. Never clamp
    // the pan against (innerHeight - visualViewport.height): it can be zero
    // while the keyboard still covers a full row of the page.
    const scroll = Math.max(0, window.scrollY || 0);
    const offset = Math.max(0, viewport?.offsetTop || 0);
    const pageTop = Math.round(Math.max(0, viewport?.pageTop || scroll + offset));
    const top = Math.max(0, Math.round(pageTop - scroll));
    const visible = viewport?.height || layout;
    const docked = rect?.height && rect.width >= window.innerWidth * .7 && rect.bottom >= layout - 1;
    const height = Math.round(docked ? Math.min(visible, rect.top - top) : visible);
    const zoomed = viewport && Math.abs(viewport.scale - 1) > .01;
    if (width !== window.innerWidth) {
      width = window.innerWidth;
      baseline = layout;
    }
    if (suspended || document.hidden || !mobile.matches || zoomed ||
        !input?.matches(composers) || !input.getClientRects().length) {
      if (!zoomed && !document.hidden && !suspended) baseline = layout;
      reset();
      return;
    }
    baseline = Math.max(baseline, layout);
    if (height <= 0 || (baseline - height < 64 && !docked && top < 64)) {
      reset();
      return;
    }
    clearPan = true;
    root.style.setProperty('--composer-page-top', pageTop + 'px');
    root.style.setProperty('--composer-top', top + 'px');
    root.style.setProperty('--composer-height', height + 'px');
    root.dataset.composerViewport = height < 270 ? 'small' : height < 450 ? 'compact' : 'regular';
  }

  function schedule() {
    if (!frame && !suspended) frame = requestAnimationFrame(sync);
  }
  function settleViewport() {
    clearTimeout(settle);
    clearTimeout(finalCheck);
    schedule();
    // Some WebViews emit the last resize before finishing their animation.
    settle = setTimeout(schedule, 100);
    finalCheck = setTimeout(() => {
      schedule();
      if (!root.hasAttribute('data-composer-viewport')) {
        reset();
        clearPan = false;
      }
    }, 420);
  }
  function pause() {
    suspended = true;
    cancelAnimationFrame(frame);
    frame = 0;
    clearTimeout(settle);
    clearTimeout(finalCheck);
    reset();
  }
  function resume() {
    suspended = false;
    settleViewport();
  }
  window.addEventListener('resize', settleViewport, {passive:true});
  window.addEventListener('scroll', schedule, {passive:true});
  viewport?.addEventListener('scrollend', settleViewport, {passive:true});
  window.addEventListener('orientationchange', settleViewport);
  viewport?.addEventListener('resize', settleViewport, {passive:true});
  viewport?.addEventListener('scroll', schedule, {passive:true});
  keyboard?.addEventListener('geometrychange', settleViewport);
  document.addEventListener('focusin', settleViewport);
  document.addEventListener('focusout', settleViewport);
  window.addEventListener('pagehide', pause);
  window.addEventListener('pageshow', resume);
  window.addEventListener('focus', resume);
  document.addEventListener('visibilitychange', () => document.hidden ? pause() : resume());

  // Prefer native content sizing. Older Android WebViews need a measured height.
  const action = document.querySelector('#story-action');
  if (CSS.supports('field-sizing', 'content')) return () => {};
  function fitAction() {
    if (!mobile.matches || !action.clientWidth) return;
    const scroll = action.scrollTop;
    action.style.removeProperty('--action-height');
    action.style.setProperty('--action-height', (action.scrollHeight + action.offsetHeight - action.clientHeight) + 'px');
    action.scrollTop = scroll;
  }
  action.addEventListener('input', fitAction);
  if (window.ResizeObserver) {
    let previousWidth;
    new ResizeObserver(() => {
      if (previousWidth === action.clientWidth) return;
      previousWidth = action.clientWidth;
      fitAction();
    }).observe(action);
  }
  return fitAction;
}
