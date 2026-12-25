import type { CinemaBinding } from './cinemaLibrary';
import type { ProjectFileReference } from '../services/fs/projectFiles';

export type ModelJobStatus = 'unknown' | 'pending' | 'downloading' | 'ready' | 'incompatible'
  | 'expired' | 'failed' | 'published' | 'applied' | 'dismissed';

export interface ModelJob {
  id: string;
  version: 1;
  revision: number;
  ownerId: string;
  projectEpoch: number;
  canvasId: string;
  canvasEpoch: number;
  nodeId: string;
  instanceId: string;
  profileId: string;
  connectionId: string;
  connectionHash: string;
  inputHash: string;
  sourceIds: string[];
  faces?: number;
  base?: CinemaBinding;
  status: ModelJobStatus;
  createdAt: number;
  remoteId?: string;
  credits?: number;
  candidate?: ProjectFileReference;
  adopted?: CinemaBinding;
  triangles?: number;
}

export function isOpenModelJob(job: ModelJob) {
  return job.status === 'unknown' || job.status === 'pending' || job.status === 'downloading'
    || job.status === 'ready' || job.status === 'incompatible';
}

export interface ModelJobInput {
  /** Ephemeral confirmation of the exact (possibly resized) bytes shown in the form. */
  reviewDigests?: string[];
  /** Only the editable node keeps text. The receipt keeps its fingerprint. */
  prompt?: string;
  /** Ephemeral. Never copy URLs, brush selections or instructions to a receipt. */
  mesh?: { binding: CinemaBinding; instruction: string } & (
    | { operation: 'edit'; scope: 'whole' | 'faces'; selection: number[] }
    | { operation: 'segment'; granularity: 'coarse' | 'medium' | 'fine'; url?: string; originJobId?: string }
  );
  profileId: string;
  connectionId: string;
  sourceIds: string[];
  faces?: number;
}
