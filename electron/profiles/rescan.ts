import type { ProfileScanSummary } from '../../src/shared/ipc';
import type { SettingsStore } from '../settings-store';
import { detectProfilesWithStatus, mergeDetectedProfiles } from './detect';

/** Startup and all windows share a discovery through the end of its save. */
export class ProfileRescanner {
  private readonly store: Pick<SettingsStore, 'get' | 'update'>;
  private readonly controller = new AbortController();
  private scheduled?: NodeJS.Timeout;
  private pending?: Promise<ProfileScanSummary>;

  constructor(store: Pick<SettingsStore, 'get' | 'update'>) {
    this.store = store;
  }

  schedule(): void {
    if (this.scheduled || this.pending || this.controller.signal.aborted) return;
    this.scheduled = setTimeout(() => {
      void this.refresh().catch((error: unknown) => console.warn('[lookout] profile detection failed', error));
    }, 4000);
  }

  refresh(): Promise<ProfileScanSummary> {
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
    this.pending ??= this.scan().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  dispose(): void {
    clearTimeout(this.scheduled);
    this.controller.abort();
  }

  private async scan(): Promise<ProfileScanSummary> {
    const { signal } = this.controller;
    const result: ProfileScanSummary = { added: 0, names: [], incomplete: true };
    if (signal.aborted) return result;
    const { profiles, incompleteProviders } = await detectProfilesWithStatus({ signal });
    if (signal.aborted) return result;
    result.incomplete = incompleteProviders.size > 0;
    const current = this.store.get().profiles;
    const merged = mergeDetectedProfiles(current, profiles, incompleteProviders);
    if (merged === current) return result;
    await this.store.update((draft) => {
      if (signal.aborted) return;
      // The store can pick up another edit before this queued update runs.
      const start = draft.profiles.length;
      draft.profiles = this.store.get().profiles === current
        ? merged : mergeDetectedProfiles(draft.profiles, profiles, incompleteProviders);
      // Discovery only appends new profiles. Existing ones keep their order.
      result.added = draft.profiles.length - start;
      result.names = draft.profiles.slice(start, start + 5).map((profile) => profile.name);
    });
    return result;
  }
}
