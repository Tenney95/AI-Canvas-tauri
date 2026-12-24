/** Single-shot movie project. Coordinates are right handed, in metres, Y up, forward -Z. */
import type { CinemaBinding } from './cinemaLibrary';
import type { DirectorProjectFileReference } from './directorScene';
import type { PrevisCameraKeyframe, PrevisObjectKeyframe, PrevisVector } from './directorPrevis';

export type CinemaReference = DirectorProjectFileReference;
export type Vec3 = PrevisVector;
export type Point = [number, number];
export type CinemaProfile =
  | { kind: 'extrude'; profile: Point[]; height: number } // XZ footprint extruded symmetrically along Y
  | { kind: 'lathe'; profile: Point[] } // radius, Y
  | { kind: 'loft'; sections: [number, Point[]][] }; // increasing Z with corresponding XY vertices

export type CinemaGeometry = CinemaProfile
  | { kind: 'box' | 'ellipsoid' | 'cylinder'; size: Vec3 }
  | { kind: 'tube'; points: Vec3[]; radius: number };

export type CinemaFinish = 'alloy' | 'paint' | 'glass' | 'rubber' | 'light' | 'jet';
export interface CinemaPiece {
  geometry: CinemaGeometry;
  at: Vec3;
  rotation: Vec3;
  color: string;
  finish: CinemaFinish;
  mirror?: boolean; // also reflect across the part's local X=0
  repeat?: { count: number; step: Vec3 };
}

export interface CinemaPart {
  id: string;
  name: string;
  anchor: Vec3;
  pieces: CinemaPiece[];
}

export interface CinemaActor {
  model?: CinemaBinding;
  id: string;
  name: string;
  scale: number;
  keyframes: PrevisObjectKeyframe[];
  parts: CinemaPart[];
}

export interface CinemaEnvironment {
  landscape: 'fjord' | 'ocean' | 'snow' | 'space';
  sky: 'dawn' | 'noon' | 'dusk' | 'night';
  portal: boolean;
  haze: number;
  seed: number;
}

export interface CinemaScene {
  schemaVersion: 1;
  title: string;
  duration: number;
  aspectRatio: '16:9' | '2.39:1';
  environment: CinemaEnvironment;
  score: 'swell' | 'pulse' | 'ambient';
  camera: { keyframes: PrevisCameraKeyframe[] };
  actors: CinemaActor[];
}

export interface CinemaTarget {
  actorId: string;
  partId?: string;
}
