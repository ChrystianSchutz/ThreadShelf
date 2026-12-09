import { useState } from 'react';
import { useUIStore } from '../store';

export function LibraryBackup() {
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  async function download() {
    setBusy(true);
    setStatus('Preparing backup…');
    try {
      const { pinnedConversations, savedSearches, passages } = useUIStore.getState();
      const res = await fetch('/api/archive/backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinnedConversations, savedSearches, passages }),
      });
      if (!res.ok) throw new Error((await res.json()).error || 'Backup failed');
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = 'threadshelf-library.json.gz';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      setStatus('Download started.');
    } catch (err) {
      setStatus((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function restoreBrowser() {
    try {
      const res = await fetch('/api/archive/restored-preferences');
      if (!res.ok) throw new Error('Could not load restored bookmarks');
      const prefs = await res.json();
      if (!prefs) {
        setStatus('This library has no restored browser data.');
        return;
      }
      const state = useUIStore.getState();
      const merge = <T,>(current: T[], incoming: T[], key: (p: T) => string) =>
        Array.from(new Map([...current, ...incoming].map((p) => [key(p), p])).values());
      useUIStore.setState({
        pinnedConversations: merge(state.pinnedConversations, prefs.pinnedConversations, (p) =>
          JSON.stringify([p.collection, p.sourceFile, p.conversationKey]),
        ),
        savedSearches: merge(state.savedSearches, prefs.savedSearches, (p) => p.id),
        passages: merge(state.passages, prefs.passages, (p) => p.id),
      });
      setStatus('Restored bookmarks, pins and saved searches to this browser.');
    } catch (err) {
      setStatus((err as Error).message);
    }
  }
  return (
    <section className="panel">
      <div className="panel-head">
        <h3>Library backup</h3>
      </div>
      <div className="panel-body">
        <p>
          Save conversations, collections, archived attachments, master prompts and this browser’s
          bookmarks in one file.
        </p>
        <button className="btn" onClick={() => void download()} disabled={busy}>
          Download backup
        </button>
        <details>
          <summary>Restore on another computer</summary>
          <p>Restore into a new folder, then start the restored library.</p>
          <pre>
            npx threadshelf restore threadshelf-library.json.gz restored-library{'\n'}npx
            threadshelf --data-dir restored-library
          </pre>
          <p>In the restored library, merge your saved searches and bookmarks into this browser.</p>
          <button className="btn" onClick={() => void restoreBrowser()}>
            Restore browser bookmarks
          </button>
        </details>
        <p role="status">{status}</p>
      </div>
    </section>
  );
}
