import { applySettingsDelta, type SettingsUpdate } from '../shared/settings-update';
import { getState, pushToast, setState } from './store';

let refresh: Promise<void> | undefined;

/** A missed event or an acknowledgement arriving first needs an authoritative copy. */
export async function catchUpSettings(revision: number): Promise<void> {
  if (getState().settingsRevision >= revision) return;
  if (refresh) await refresh;
  if (getState().settingsRevision >= revision) return;
  refresh ??= window.lookout.getSettings().then(receiveSettings).finally(() => { refresh = undefined; });
  await refresh;
  if (getState().settingsRevision < revision) throw new Error('The latest settings are unavailable.');
}

export function receiveSettings(update: SettingsUpdate): void {
  const { settings, settingsRevision } = getState();
  if (update.revision < settingsRevision) return;
  if (update.revision === settingsRevision) {
    // A parse or I/O warning can arrive without a change to the settings.
    if ('settings' in update) setState({ settingsWarnings: update.warnings });
    return;
  }
  if ('delta' in update && update.revision !== settingsRevision + 1) {
    void catchUpSettings(update.revision).catch(() => {
      pushToast({ tone: 'error', title: 'Could not refresh settings' });
    });
    return;
  }
  setState({
    settingsRevision: update.revision,
    settings: 'settings' in update ? update.settings : applySettingsDelta(settings, update.delta),
    settingsWarnings: update.warnings,
  });
}
