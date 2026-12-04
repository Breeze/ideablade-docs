// Settings in one place. Environment variables override the ones that differ between machines.

export const config = {
  /** The site the retrieval experiments (npm run crawl, index, eval) read by default. */
  siteUrl: new URL('https://breeze.github.io/breeze-client-v3/'),
  crawlConcurrency: 4,
  /** A crawl that finds more pages than this fails, rather than storing part of a site. */
  maxPages: 1000,
  /** Likewise for the code files of a GitHub source that includes its code. */
  maxCodeFiles: 3000,

  /** The database in the PostgreSQL container of compose.yaml (port 5433). */
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://ideablade_docs:ideablade_docs_dev@127.0.0.1:5433/ideablade_docs',

  ollamaUrl: process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434',
  embeddingModel: 'qwen3-embedding:0.6b',
  /** The column is vector(1024); another size needs a new column. */
  embeddingDimensions: 1024,
  embedBatchSize: 16,
  /**
   * Put before a question, not before the documentation. Qwen3 embedding models are trained with
   * an instruction like this one; another model may need a different one, or none.
   */
  queryPrefix:
    'Instruct: Given a question about a software library, retrieve documentation passages that answer it\nQuery: ',

  /** How many results each search returns before fusion and reranking. */
  candidates: 40,
  /** How many of the fused results the reranker reads. Each costs one model run. */
  rerankCandidates: Number(process.env.RERANK_CANDIDATES ?? 20),
  /**
   * The longest input the reranker reads, in its own tokens (question included). Longer chunks
   * are cut short. The cost of a transformer grows faster than its input, so this decides speed.
   */
  rerankMaxTokens: Number(process.env.RERANK_MAX_TOKENS ?? 512),
  /**
   * 'cpu', or 'dml' (DirectML) to run on a Windows GPU. On the development laptop (GTX 1650 Max-Q,
   * NVIDIA driver 31.0.15.3892 from August 2024), 'dml' on that GPU crashed Windows twice
   * (bugcheck 0x119, VIDEO_SCHEDULER_INTERNAL_ERROR), so keep 'cpu' there.
   */
  rerankDevice: (process.env.RERANK_DEVICE ?? 'cpu') as 'cpu' | 'dml',
  /**
   * Which GPU DirectML uses, in the order Windows lists them. On a laptop, 0 is usually the
   * integrated one: here an Intel Iris Plus, and 1 the GTX 1650.
   */
  rerankDmlAdapter: Number(process.env.RERANK_DML_ADAPTER ?? 1),
  defaultReranker: 'gte-modernbert',
  defaultChunker: 'heading',
  topK: 6,
} as const;
