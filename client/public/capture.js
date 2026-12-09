const sender = window.opener;
const statusLine = document.getElementById('status');
const timeout = setTimeout(() => {
  statusLine.textContent = 'Capture timed out. Open the chat, allow popups and try again.';
  window.removeEventListener('message', receive);
}, 120000);
async function receive(event) {
  if (
    !sender ||
    event.source !== sender ||
    event.origin !== 'https://openrouter.ai' ||
    event.data?.type !== 'threadshelf.capture'
  )
    return;
  window.removeEventListener('message', receive);
  clearTimeout(timeout);
  window.opener = null;
  try {
    const data = event.data.payload;
    const url = new URL(data.sourceUrl);
    const room = url.searchParams.get('room');
    if (url.origin !== event.origin || !room || !Array.isArray(data.turns) || !data.turns.length)
      throw new Error('No readable conversation.');
    const form = new FormData();
    form.append(
      'file',
      new Blob([JSON.stringify(data)], { type: 'application/json' }),
      'capture.json',
    );
    statusLine.textContent = 'Indexing the conversation locally…';
    const res = await fetch('/api/ingest-capture', { method: 'POST', body: form });
    const result = await res.json();
    if (!res.ok || !result.saved)
      throw new Error(result.error || 'Could not index the conversation.');
    statusLine.textContent = 'Saved to the OpenRouter collection.';
  } catch (error) {
    statusLine.textContent = error.message;
  }
}
if (sender) {
  window.addEventListener('message', receive);
  sender.postMessage('threadshelf.ready', 'https://openrouter.ai');
} else {
  clearTimeout(timeout);
  statusLine.textContent = 'Use the bookmark from Add data inside an OpenRouter conversation.';
}
