import type { ProjectFileReference } from '../services/fs/projectFiles';

/** Session handles, page contents and native paths never enter the canvas. */
export type OfflinePage = {
  kind: 'offline';
  title: string;
  count: number;
  file: ProjectFileReference;
};

export type WebPreview = OfflinePage | { kind: 'website'; url: string };
