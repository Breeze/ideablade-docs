// What the store needs from the embedding model, on a local Ollama through LangChain. A search
// doesn't retry, so nobody waits for a service that is away; ingestion does.

import { OllamaEmbeddings } from '@langchain/ollama';
import { config } from '../config.ts';
import { modelId } from '../embed.ts';

export { modelId };

/** The message is meant for an admin. */
export class EmbeddingError extends Error {}

const client = (maxRetries: number, timeoutSeconds: number) =>
  new OllamaEmbeddings({
    model: config.embeddingModel,
    baseUrl: config.ollamaUrl,
    dimensions: config.embeddingDimensions,
    // Fail on a text that is too long, rather than silently leaving out its end.
    truncate: false,
    maxRetries,
    // Ollama's runner can hang and never answer (ollama/ollama#17428). A request that times out is
    // retried; the Docker image's watchdog restarts the runner meanwhile.
    fetch: (input, init) => {
      const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
      return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
    },
  });

// Both include loading the model, which Ollama unloads after 5 idle minutes: 37 seconds in the
// Docker image on the development laptop. A request that ends first makes Ollama give up the load.
/** A question takes well under a second once the model is loaded. */
const forQueries = client(0, 120);
/** A batch of code passages takes seconds on a GPU, and up to a minute or so on a slow CPU. */
const forDocuments = client(4, 300);

export async function embedQuery(question: string): Promise<number[]> {
  return check([await wrap(() => forQueries.embedQuery(config.queryPrefix + question))], 1)[0]!;
}

export async function embedDocuments(texts: string[]): Promise<number[][]> {
  return check(await wrap(() => forDocuments.embedDocuments(texts)), texts.length);
}

async function wrap<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/not found/i.test(message))
      throw new EmbeddingError(`Ollama doesn't have the model. Run: ollama pull ${config.embeddingModel}`, { cause: error });
    if (error instanceof Error && error.name === 'TimeoutError')
      throw new EmbeddingError(
        `Ollama at ${config.ollamaUrl} didn't answer in time. If its runner hangs, restart Ollama, or end the runner (llama-server).`,
        { cause: error },
      );
    throw new EmbeddingError(`Ollama at ${config.ollamaUrl} could not embed the text. Is it running? (${message})`, {
      cause: error,
    });
  }
}

function check(vectors: number[][], count: number): number[][] {
  if (vectors.length !== count)
    throw new EmbeddingError(`${config.embeddingModel} returned ${vectors.length} vectors for ${count} texts.`);
  const wrong = vectors.find((v) => v.length !== config.embeddingDimensions);
  if (wrong)
    throw new EmbeddingError(
      `${config.embeddingModel} returned ${wrong.length} dimensions; the store needs ${config.embeddingDimensions}.`,
    );
  return vectors;
}
