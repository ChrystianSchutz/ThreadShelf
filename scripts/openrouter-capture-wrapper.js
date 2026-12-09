// The Add data screen inserts its own origin and the bundled OpenRouter reader.
(() => {
  const origin = /* local origin */ null;
  if (
    location.origin !== 'https://openrouter.ai' ||
    !new URLSearchParams(location.search).get('room')
  ) {
    alert('Open an OpenRouter chat first.');
    return;
  }
  const popup = window.open(origin + '/capture.html', '_blank');
  if (!popup) {
    alert('Allow the ThreadShelf popup to save this chat.');
    return;
  }
  let ready = false;
  let payload;
  function deliver() {
    if (!ready || !payload) return;
    popup.postMessage({ type: 'threadshelf.capture', payload }, origin);
    window.removeEventListener('message', handshake);
  }
  function handshake(event) {
    if (event.origin === origin && event.source === popup && event.data === 'threadshelf.ready') {
      ready = true;
      deliver();
    }
  }
  function send(conversation) {
    payload = conversation;
    deliver();
  }
  window.addEventListener('message', handshake);
  setTimeout(() => window.removeEventListener('message', handshake), 120000);
  /* bundled reader */
})();
