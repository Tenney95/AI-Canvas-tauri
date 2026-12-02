import type { EpisodeAssetKind } from '../../types/episodeAssets';
import type { WorkbenchEditorTab } from '../../types/scriptWorkbench';

export const WORKBENCH_ASSET_KINDS: Partial<Record<WorkbenchEditorTab, EpisodeAssetKind>> = {
  characters: 'character', scenes: 'scene', props: 'prop',
};
