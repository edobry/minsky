// The client of the embedding service. The service's address comes from EMBEDDING_URL.
const DEFAULT_URL = "https://api.vector-cloud.example/v1/embed";

/** Send TEXT to the embedding service and return its vector. */
export async function embed(text: string): Promise<number[]> {
  const response = await fetch(process.env.EMBEDDING_URL ?? DEFAULT_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`the embedding service answered ${response.status}`);
  const body = (await response.json()) as { embedding: number[] };
  return body.embedding;
}
