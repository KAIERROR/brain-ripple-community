// hold ⌘Q to quit Brain Ripple while work is running. Injected on every page load.
// Adapted from CopilotKit/openbot desktop/src-tauri/src/quit-shortcut.js (MIT): listen on the window, in the
// capture phase, so the shortcut belongs to this window and no page handler can swallow it.
(() => {
  if (window.__brainRippleQuitHold) return;
  window.__brainRippleQuitHold = true;
  let timer = null;
  let banner = null;

  const invoke = (command, args) => {
    const internals = window.__TAURI_INTERNALS__;
    return typeof internals?.invoke === 'function' ? internals.invoke(command, args) : Promise.resolve(null);
  };
  const keyOf = (event) => {
    const written = String(event.key ?? '').toLowerCase();
    if (written.length !== 1 || written.charCodeAt(0) < 0x80) return written;
    const physical = /^Key([A-Z])$/.exec(event.code ?? '');
    return physical ? physical[1].toLowerCase() : written;
  };
  const clear = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    banner?.remove();
    banner = null;
  };
  const show = (running) => {
    banner?.remove();
    banner = document.createElement('div');
    banner.setAttribute('role', 'status');
    banner.textContent = running > 0
      ? `按住 ⌘Q 結束 Brain Ripple：還有 ${running} 件工作在跑，結束會停止它們。`
      : '按住 ⌘Q 結束 Brain Ripple';
    Object.assign(banner.style, {
      position: 'fixed', top: '12px', left: '50%', transform: 'translateX(-50%)', zIndex: '2147483647',
      padding: '10px 16px', borderRadius: '10px', background: 'rgba(20,20,20,0.92)', color: '#fff',
      font: '14px -apple-system, BlinkMacSystemFont, sans-serif', pointerEvents: 'none',
    });
    document.documentElement.append(banner);
  };

  window.addEventListener('keydown', (event) => {
    if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || keyOf(event) !== 'q') return;
    event.preventDefault();
    event.stopPropagation();
    // Held down, the key repeats: the timer started on the first press decides.
    if (event.repeat || timer !== null) return;
    invoke('quit_request', { held: false }).then((answer) => {
      if (answer?.status !== 'hold') return;
      show(answer.running);
      timer = setTimeout(() => {
        timer = null;
        void invoke('quit_request', { held: true });
      }, answer.hold_ms);
    }).catch(() => { clear(); });
  }, true);
  window.addEventListener('keyup', (event) => {
    if (event.key === 'Meta' || keyOf(event) === 'q') clear();
  }, true);
  window.addEventListener('blur', clear);
})();
