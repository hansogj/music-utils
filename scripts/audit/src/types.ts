export type Severity = 'SEVERE' | 'HIGH' | 'MODERATE';

export interface Issue {
  severity: Severity;
  code: string;
  file?: string;
  message: string;
  suggestion?: string;
}

export interface TrackTags {
  title?: string;
  trackNo?: string;
  trackNoTotal?: string;
  artist?: string;
  albumArtist?: string;
  album?: string;
  year?: string;
  discNumber?: string;
  noOfDiscs?: string;
  genre?: string;
  comment?: string;
  originalYear?: string; // ORIGINALDATE (FLAC) / TORY (MP3)
  discogsReleaseId?: string;
  discogsMasterId?: string;
}

export interface TrackInfo {
  filePath: string;
  fileName: string;
  ext: 'mp3' | 'flac';
  tags: TrackTags;
  parsedName: string | undefined;
  tagReadError?: string;
}

export interface AlbumLayout {
  letterDir?: string;
  // Non-letter grouping layer above the artist, e.g. a country folder.
  groupDir?: string;
  artistName: string;
  albumFolder: string;
  albumPath: string;
}

export interface DiscogsSearchResult {
  id: number;
  title: string;
  year?: string;
  originalYear?: string; // master year, falling back to `year`
  masterId?: number;
  releaseUrl: string;
  masterUrl?: string;
  genre?: string[];
  style?: string[];
  trackCount?: number; // tracks in this release (type_=track only)
  matchScore?: number; // 0–1 similarity against local files; undefined = not yet scored
  format?: string[]; // as Discogs' search lists it: ["CD", "Album"], ["Vinyl", "LP", "Album"], ["File", "FLAC"]
  owned?: boolean; // in the user's Discogs collection (the CSV export, digital releases only)
}

// Original release year resolved from a release ID already in the album's tags.
// Where an original year came from: the master's year, the earliest version of a master
// without one, or the release's own (no master, or neither gives a year).
export type YearSource = 'master' | 'versions' | 'release';

export interface OriginalYear {
  releaseId: string;
  year?: string; // master year, else its earliest version's, else the release year
  yearSource?: YearSource;
  releaseYear?: string;
  masterId?: number;
}

export interface AlbumAudit {
  layout: AlbumLayout;
  tracks: TrackInfo[];
  issues: Issue[];
  discogsResults?: DiscogsSearchResult[];
  originalYear?: OriginalYear;
  // The Discogs release the album was tagged from (tags, comment URL or info.txt).
  releaseId?: string;
}

// A folder with the .ignore-music-audit marker (walk.ts): not audited, nor anything below it.
export interface SkippedFolder {
  path: string;
  skipped: true;
  reason: string; // the marker's first line ('' when empty)
}

export interface AuditReport {
  root: string;
  date: string;
  // A --repair / --retag / --auto run's scan: the albums as they were before any fix.
  beforeRepair?: boolean;
  audits: AlbumAudit[];
  skipped: SkippedFolder[];
  summary: {
    albumsScanned: number;
    foldersSkipped: number;
    tracksScanned: number;
    albumsWithIssues: number;
    issuesBySeverity: Record<Severity, number>;
  };
}
