import type { DramaAsset } from '../../types/dramaAssets';

export interface DramaAssetEditFields {
  name: string;
  summary: string;
  visualNotes: string;
  storyRole: string;
  propType?: 'weapon';
}

export function assetEditFields(asset: DramaAsset): DramaAssetEditFields {
  return { name: asset.name.trim(), summary: asset.summary?.trim() ?? '', visualNotes: asset.visualNotes?.trim() ?? '',
    storyRole: asset.storyRole?.trim() ?? '', ...(asset.kind === 'prop' ? { propType: asset.propType } : {}) };
}
