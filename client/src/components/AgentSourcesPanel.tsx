import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import type { AgentSourceStatus } from '../types';

function SourceRow({ source, refresh }: { source: AgentSourceStatus; refresh: () => void }) {
  const [updates, setUpdates] = useState(false);
  const [preview, setPreview] = useState<{
    files: number;
    conversations: number;
    skipped: number;
  }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function act(action: 'preview' | 'connect' | 'stop') {
    setPending(true);
    setError('');
    try {
      if (action === 'preview') setPreview(await api.previewAgentSource(source.id));
      else {
        await api.updateAgentSource(source.id, action, updates || source.enabled);
        refresh();
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(false);
    }
  }
  return (
    <section
      className="panel-body"
      aria-label={source.id === 'codex' ? 'Codex sessions' : 'Claude Code sessions'}
    >
      <h4>{source.id === 'codex' ? 'Codex' : 'Claude Code'}</h4>
      <p style={{ overflowWrap: 'anywhere' }}>{source.folder}</p>
      {!source.available && <p>Session folder not found.</p>}
      {source.available && !source.watching && !source.busy && (
        <>
          <button className="btn" disabled={pending} onClick={() => void act('preview')}>
            Preview sessions
          </button>
          {preview && (
            <div>
              <p>
                Conversations: {preview.conversations} · JSONL files: {preview.files} · Skipped:{' '}
                {preview.skipped}
              </p>
              <label>
                <input
                  type="checkbox"
                  checked={updates || source.enabled}
                  disabled={pending || source.enabled}
                  onChange={(e) => setUpdates(e.target.checked)}
                />{' '}
                Keep this collection updated while ThreadShelf is running
              </label>
              <button className="btn" disabled={pending} onClick={() => void act('connect')}>
                Import into {source.collection}
              </button>
            </div>
          )}
        </>
      )}
      {source.busy && <p role="status">Indexing sessions into {source.collection}…</p>}
      {source.message && <p role="status">{source.message}</p>}
      {source.watching && <p>Watching for new and changed sessions.</p>}
      {(source.enabled || source.busy) && (
        <button className="btn" disabled={pending} onClick={() => void act('stop')}>
          {source.enabled ? 'Stop automatic updates' : 'Stop import'}
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export function AgentSourcesPanel({ onRefresh }: { onRefresh: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const sources = useQuery({
    queryKey: ['agent-sources'],
    enabled: open,
    queryFn: () => api.agentSources(),
    refetchInterval: (query) => {
      if (!open) return false;
      const data = query.state.data;
      if (data?.some((s) => s.busy)) return 1200;
      return data?.some((s) => s.enabled) ? 7000 : false;
    },
  });
  const wasBusy = useRef(false);
  useEffect(() => {
    const busy = sources.data?.some((s) => s.busy) ?? false;
    if (wasBusy.current && !busy) void onRefresh();
    wasBusy.current = busy;
  }, [sources.data, onRefresh]);
  const refresh = () => {
    void sources.refetch();
    void onRefresh();
  };
  return (
    <details
      className="panel"
      style={{ marginBottom: 16 }}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary style={{ cursor: 'pointer', padding: '12px 14px' }}>
        Connect Codex or Claude Code sessions
      </summary>
      {open && (
        <>
          <p className="panel-body">
            Preview and import your local session history. Automatic updates resume when you restart
            ThreadShelf.
          </p>
          {sources.isPending && <p className="panel-body">Checking session folders…</p>}
          {sources.isError && <p role="alert">{sources.error.message}</p>}
          {sources.data?.map((source) => (
            <SourceRow key={source.id} source={source} refresh={refresh} />
          ))}
        </>
      )}
    </details>
  );
}
