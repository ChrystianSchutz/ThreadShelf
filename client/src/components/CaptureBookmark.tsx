import { useState } from 'react';

export function CaptureBookmark() {
  const [status, setStatus] = useState('');
  const [bookmark, setBookmark] = useState('');
  async function prepare() {
    try {
      const scripts = await Promise.all(
        ['openrouter-export-browser.js', 'openrouter-capture-wrapper.js'].map(async (name) => {
          const response = await fetch('/scripts/' + name);
          if (!response.ok) throw new Error('Could not load the exporter.');
          return response.text();
        }),
      );
      const [reader, wrapper] = scripts;
      if (
        !reader?.includes('/* ThreadShelf capture callback */') ||
        !wrapper?.includes('/* bundled reader */')
      )
        throw new Error('Capture scripts are unavailable.');
      const code = wrapper
        .replace('/* local origin */ null', () => JSON.stringify(location.origin))
        .replace('/* bundled reader */', () =>
          reader.replace('/* ThreadShelf capture callback */', 'send'),
        );
      setBookmark('javascript:' + encodeURIComponent(code));
      setStatus(
        'Drag Save to ThreadShelf to your bookmarks bar. Click it inside an OpenRouter chat to save the loaded conversation.',
      );
    } catch (error) {
      setStatus((error as Error).message);
    }
  }
  return (
    <div>
      <button className="btn sm" onClick={() => void prepare()}>
        Set up one-click capture
      </button>
      {bookmark && (
        <a
          className="btn"
          ref={(node) => {
            if (node) node.setAttribute('href', bookmark);
          }}
          onClick={(e) => e.preventDefault()}
        >
          Save to ThreadShelf
        </a>
      )}
      <p role="status">{status}</p>
    </div>
  );
}
