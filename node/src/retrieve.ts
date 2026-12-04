// Search, composed from LangChain retrievers:
//
//   vector  ─┐
//            ├─ EnsembleRetriever (reciprocal rank fusion, k = 60) ── hybrid
//   keyword ─┘
//   vector or hybrid ── ContextualCompressionRetriever(CrossEncoderReranker) ── reranked
//
// The searches run in PostgreSQL: cosine distance over pgvector, and full-text search.

import { ContextualCompressionRetriever } from '@langchain/classic/retrievers/contextual_compression';
import { EnsembleRetriever } from '@langchain/classic/retrievers/ensemble';
import { Document } from '@langchain/core/documents';
import { BaseRetriever } from '@langchain/core/retrievers';
import { chunkText } from './chunkers/types.ts';
import { config } from './config.ts';
import { DocsEmbeddings } from './embed.ts';
import { CrossEncoderReranker, getReranker } from './rerank.ts';
import { searchKeywords, searchVectors, type Hit } from './store.ts';

export const methods = ['vector', 'keyword', 'hybrid', 'vector+rerank', 'hybrid+rerank'] as const;
export type Method = (typeof methods)[number];

export type Result = Hit & { rerankScore?: number; fusedRank?: number };

const embeddings = new DocsEmbeddings();
const queryVectors = new Map<string, Promise<number[]>>();

/** A question is embedded once per process, however many searches use it. */
function embedQuery(question: string) {
  let vector = queryVectors.get(question);
  if (!vector) {
    vector = embeddings.embedQuery(question);
    queryVectors.set(question, vector);
  }
  return vector;
}

const toDocument = (hit: Hit) => new Document({ pageContent: chunkText(hit), metadata: hit });

class VectorRetriever extends BaseRetriever {
  lc_namespace = ['ideablade_docs', 'retrievers'];
  chunker: string;
  k: number;
  constructor(chunker: string, k: number) {
    super();
    this.chunker = chunker;
    this.k = k;
  }
  async _getRelevantDocuments(question: string) {
    return (await searchVectors(this.chunker, await embedQuery(question), this.k)).map(toDocument);
  }
}

class KeywordRetriever extends BaseRetriever {
  lc_namespace = ['ideablade_docs', 'retrievers'];
  chunker: string;
  k: number;
  constructor(chunker: string, k: number) {
    super();
    this.chunker = chunker;
    this.k = k;
  }
  async _getRelevantDocuments(question: string) {
    return (await searchKeywords(this.chunker, question, this.k)).map(toDocument);
  }
}

export type SearchOptions = { chunker?: string; method?: Method; reranker?: string; k?: number };

export function createRetriever({
  chunker = config.defaultChunker,
  method = 'hybrid+rerank',
  reranker = config.defaultReranker,
  k = config.topK,
}: SearchOptions = {}): BaseRetriever {
  const vector = new VectorRetriever(chunker, config.candidates);
  const keyword = new KeywordRetriever(chunker, config.candidates);
  // Equal weights. It uses only the ranks, so similarity and ts_rank needn't be comparable.
  const hybrid = new EnsembleRetriever({ retrievers: [vector, keyword], weights: [0.5, 0.5] });
  const reranked = (baseRetriever: BaseRetriever) =>
    new ContextualCompressionRetriever({ baseRetriever, baseCompressor: new CrossEncoderReranker(getReranker(reranker), k) });

  switch (method) {
    case 'vector':
      return vector;
    case 'keyword':
      return keyword;
    case 'hybrid':
      return hybrid;
    case 'vector+rerank':
      return reranked(vector);
    case 'hybrid+rerank':
      return reranked(hybrid);
  }
}

export async function search(question: string, options: SearchOptions = {}): Promise<Result[]> {
  const documents = await createRetriever(options).invoke(question);
  return documents.slice(0, options.k ?? config.topK).map((d) => d.metadata as Result);
}
