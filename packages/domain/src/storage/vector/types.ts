export interface SearchResult {
  id: string;
  score: number;
  metadata?: Record<string, unknown>;
}

export interface SearchOptions {
  limit?: number;
  threshold?: number;
  filters?: Record<string, unknown>;
}

/** Signed cosine, independent of the L2 distance returned by search(). */
export interface CosineScore {
  id: string;
  cosine: number;
}

export interface VectorStorage {
  /** Whether a stored vector exists and its direction is defined, even without metadata. */
  hasVector?(id: string): Promise<boolean>;
  /** Score the supplied IDs in bulk. Missing or zero vectors have no cosine and are omitted. */
  cosineScores?(queryVector: number[], candidateIds: readonly string[]): Promise<CosineScore[]>;
  store(id: string, vector: number[], metadata?: Record<string, unknown>): Promise<void>;
  search(queryVector: number[], options?: SearchOptions): Promise<SearchResult[]>;
  delete(id: string): Promise<void>;
  getMetadata?(id: string): Promise<Record<string, unknown> | null>;
}
