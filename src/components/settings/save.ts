import type { LookoutSettings } from '../../shared/settings';
import type { SettingsPatch, SettingsReply } from '../../shared/settings-update';
import { catchUpSettings } from '../../state/settings-sync';
import { getState, pushToast } from '../../state/store';
import { bridge } from './bridge';

type DirectEdit = Omit<SettingsPatch, 'profileEdit' | 'snippets' | 'keybindings' | 'schemes'>;
type Edit = DirectEdit | ((current: Readonly<LookoutSettings>) => SettingsPatch | false);
type Saved = Extract<SettingsReply, { stale: false }>;

let queue: Promise<unknown> = Promise.resolve();

/**
 * Serialize local edits. Rebuild collection changes from the latest revision when
 * another window, a file reload or auto-detection won the race. Only explicitly
 * rejected edits can be retried, never an ambiguous IPC failure.
 */
export function updateSettings(edit: Edit): Promise<Saved | false> {
  const run = async (): Promise<Saved | false> => {
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        const { settings, settingsRevision } = getState();
        const patch = typeof edit === 'function' ? edit(settings) : edit;
        if (!patch) return false;
        const reply = await bridge().patchSettings(patch, settingsRevision);
        await catchUpSettings(reply.revision);
        if (reply.stale) continue;
        if (reply.warnings.length) {
          pushToast({ tone: 'info', title: 'Setting adjusted', body: reply.warnings.slice(0, 3).join('\n') });
        }
        return reply;
      }
      throw new Error('Settings are changing in another window. Please retry your edit.');
    } catch (error) {
      pushToast({ tone: 'error', title: 'Could not save settings', body: error instanceof Error ? error.message : String(error) });
      return false;
    }
  };

  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}
