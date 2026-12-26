import { useEffect, useState } from 'react';

import { formatDuration } from '../terminal/terminal-manager';
import { subscribeSeconds } from './ui-helpers';

/** Limit the once-a-second render to the changing text. */
export function CommandDuration({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => subscribeSeconds(setNow), []);
  return formatDuration(Math.max(0, now - startedAt));
}
