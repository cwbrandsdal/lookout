import { createRoot } from 'react-dom/client';

import '@xterm/xterm/css/xterm.css';
import './styles/tokens.css';
import './styles/base.css';
import './styles/shell.css';
import './styles/panes.css';
import './styles/overlays.css';
import App from './App';
import { boot } from './state/boot';
import { setState } from './state/store';

// Avoid laying out a throwaway loading screen on the normal fast path.
// Slow restores and unavailable hosts still get a visible status or error.
let mounted = false;
function mount() {
  if (mounted) return;
  mounted = true;
  window.clearTimeout(fallback);
  createRoot(document.getElementById('root')!).render(<App />);
}

const fallback = window.setTimeout(mount, 120);
void boot()
  .catch((error: unknown) => setState({ bootError: error instanceof Error ? error.message : String(error) }))
  .then(mount);
