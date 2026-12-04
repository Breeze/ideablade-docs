// Embeddings from a local Ollama, through LangChain's OllamaEmbeddings. Questions get the
// instruction prefix the Qwen3 embedding models expect; documents don't.

import { Embeddings } from '@langchain/core/embeddings';
import { OllamaEmbeddings } from '@langchain/ollama';
import { config } from './config.ts';
import { hash } from './site/extract.ts';
import { cacheEmbeddings, cachedEmbeddings } from './store.ts';

/** Stored with every cached vector: another model or size means other vectors. */
export const modelId = `ollama/${config.embeddingModel}/${config.embeddingDimensions}`;

export class DocsEmbeddings extends Embeddings {
  private readonly ollama = new OllamaEmbeddings({
    model: config.embeddingModel,
    baseUrl: config.ollamaUrl,
    dimensions: config.embeddingDimensions,
    // Fail on a text that is too long, rather than silently leaving out its end.
    truncate: false,
  });

  constructor() {
    super({ maxRetries: 2 });
  }

  embedQuery(question: string): Promise<number[]> {
    return this.ollama.embedQuery(config.queryPrefix + question);
  }

  /** Embeds in batches, and only the texts that aren't in the cache yet. */
  async embedDocuments(texts: string[], onProgress: (done: number) => void = () => {}): Promise<number[][]> {
    const hashes = texts.map(hash);
    const cached = await cachedEmbeddings(modelId, [...new Set(hashes)]);
    const missing = [...new Set(texts.filter((_, i) => !cached.has(hashes[i]!)))];
    for (let i = 0; i < missing.length; i += config.embedBatchSize) {
      const batch = missing.slice(i, i + config.embedBatchSize);
      const vectors = await this.ollama.embedDocuments(batch);
      const entries = batch.map((text, j): [string, number[]] => [hash(text), vectors[j]!]);
      await cacheEmbeddings(modelId, entries);
      for (const [h, v] of entries) cached.set(h, v);
      onProgress(Math.min(i + batch.length, missing.length));
    }
    return hashes.map((h) => cached.get(h)!);
  }
}
