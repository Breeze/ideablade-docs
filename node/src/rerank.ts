// Reranking: reordering the best candidates of a fast search with a model that reads the question
// and the passages together. More accurate than comparing two vectors made separately, but slower,
// so it only sees the candidates.
//
// Two kinds. Cross-encoders score one passage at a time; they run locally through Transformers.js
// (ONNX) and are downloaded to .models/ on first use. Claude reads all the candidates in one
// request and returns their order; it needs ANTHROPIC_API_KEY (from .env) and costs per search.

import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import {
  AutoModelForSequenceClassification,
  AutoTokenizer,
  env,
  type PreTrainedModel,
  type PreTrainedTokenizer,
} from '@huggingface/transformers';
import type { DocumentInterface } from '@langchain/core/documents';
import { BaseDocumentCompressor } from '@langchain/core/retrievers/document_compressors';
import { config } from './config.ts';

env.cacheDir = path.resolve(import.meta.dirname, '..', '.models');

/** A cross-encoder that runs here. */
export type LocalReranker = {
  kind: 'local';
  name: string;
  model: string;
  /** Which ONNX file: fp32 is model.onnx, q8 is model_quantized.onnx. */
  dtype: 'fp32' | 'fp16' | 'q8';
  /** The longest input the model was trained for, in tokens. */
  maxTokens: number;
  description: string;
};

/** Claude, through the Anthropic API: it reads all the candidates at once and puts them in order. */
export type ClaudeReranker = {
  kind: 'claude';
  name: string;
  model: string;
  description: string;
};

export type RerankerInfo = LocalReranker | ClaudeReranker;

export const rerankers: RerankerInfo[] = [
  {
    kind: 'claude',
    name: 'claude-haiku',
    model: 'claude-haiku-5-5',
    description: 'Claude Haiku 5.5 through the Anthropic API. Needs ANTHROPIC_API_KEY; about $0.001 a search.',
  },
  {
    kind: 'local',
    name: 'minilm',
    model: 'Xenova/ms-marco-MiniLM-L-6-v2',
    dtype: 'fp32',
    maxTokens: 512,
    description: '23M parameters, trained on web search (MS MARCO). The RAG project used it.',
  },
  {
    kind: 'local',
    name: 'gte-modernbert',
    model: 'Alibaba-NLP/gte-reranker-modernbert-base',
    dtype: 'fp32',
    maxTokens: 8192,
    description: '149M parameters, ModernBERT, trained with code among its data.',
  },
  {
    kind: 'local',
    name: 'mxbai-base',
    model: 'mixedbread-ai/mxbai-rerank-base-v1',
    dtype: 'fp32',
    maxTokens: 512,
    description: '184M parameters, DeBERTa-v3.',
  },
  {
    kind: 'local',
    name: 'bge-m3',
    model: 'onnx-community/bge-reranker-v2-m3-ONNX',
    dtype: 'q8',
    maxTokens: 8192,
    description: '568M parameters, XLM-RoBERTa (8-bit here, for speed on a CPU).',
  },
];

export function getReranker(name: string): RerankerInfo {
  const reranker = rerankers.find((r) => r.name === name);
  if (!reranker) throw new Error(`Unknown reranker "${name}". Choose one of: ${rerankers.map((r) => r.name).join(', ')}.`);
  return reranker;
}

const loaded = new Map<string, Promise<[PreTrainedTokenizer, PreTrainedModel]>>();

function load(info: LocalReranker) {
  let model = loaded.get(info.name);
  if (!model) {
    model = Promise.all([
      AutoTokenizer.from_pretrained(info.model),
      AutoModelForSequenceClassification.from_pretrained(info.model, {
        dtype: info.dtype,
        device: config.rerankDevice,
        ...(config.rerankDevice === 'dml' && {
          session_options: { executionProviders: [{ name: 'dml', deviceId: config.rerankDmlAdapter }] },
        }),
      }),
    ]);
    loaded.set(info.name, model);
  }
  return model;
}

/** A relevance score per passage: higher means a better answer. Comparable within one model only. */
export function score(info: RerankerInfo, question: string, passages: string[]): Promise<number[]> {
  return info.kind === 'claude' ? scoreWithClaude(info, question, passages) : scoreLocally(info, question, passages);
}

let anthropic: Anthropic | undefined;

const Ranking = z.object({
  ranking: z.array(z.number().int()).describe('Passage numbers, the best answer first.'),
});

const rankingInstructions = `You rank passages from the documentation of Breeze 3, a data management library for JavaScript and TypeScript clients, by how well each one answers a developer's question.

Put a passage first when it directly answers the question or documents the API it names. A passage that only mentions the same words ranks below one that explains how to do what was asked. Give the number of every passage, each once.`;

/**
 * Listwise: Claude reads the question and all the passages in one request and returns their
 * order. The order becomes scores (the first gets the highest), so it fits the same interface as
 * the cross-encoders. A passage it leaves out ranks last.
 */
async function scoreWithClaude(info: ClaudeReranker, question: string, passages: string[]): Promise<number[]> {
  anthropic ??= new Anthropic();
  const listed = passages.map((p, i) => `<passage number="${i + 1}">\n${p}\n</passage>`).join('\n\n');
  const response = await anthropic.messages.parse({
    model: info.model,
    max_tokens: 4000,
    // Ordering passages needs little thought; low effort keeps it quick.
    output_config: { effort: 'low', format: zodOutputFormat(Ranking) },
    system: rankingInstructions,
    messages: [{ role: 'user', content: `<question>${question}</question>\n\n<passages>\n${listed}\n</passages>` }],
  });
  if (response.stop_reason === 'refusal' || !response.parsed_output)
    throw new Error(`${info.model} returned no ranking (stop reason ${response.stop_reason}).`);

  const scores = passages.map(() => -1);
  const seen = new Set<number>();
  const order = response.parsed_output.ranking.filter((n) => n >= 1 && n <= passages.length && !seen.has(n) && seen.add(n));
  order.forEach((n, position) => (scores[n - 1] = passages.length - position));
  return scores;
}

async function scoreLocally(info: LocalReranker, question: string, passages: string[], batchSize = 8): Promise<number[]> {
  const [tokenizer, model] = await load(info);
  const maxLength = Math.min(info.maxTokens, config.rerankMaxTokens);
  // Transformers.js cuts a pair that is too long at its end, which drops the closing separator
  // token. So the passage is shortened first, leaving room for the question and 4 special tokens.
  const room = maxLength - tokenizer.encode(question, { add_special_tokens: false }).length - 4;
  const fitted = passages.map((passage, index) => {
    const ids = tokenizer.encode(passage, { add_special_tokens: false });
    return ids.length <= room
      ? { index, text: passage, tokens: ids.length }
      : { index, text: tokenizer.decode(ids.slice(0, room), { skip_special_tokens: true }), tokens: room };
  });
  // A batch is padded to its longest passage, so passages of similar length go together.
  fitted.sort((a, b) => a.tokens - b.tokens);

  const scores = new Array<number>(passages.length);
  for (let i = 0; i < fitted.length; i += batchSize) {
    const batch = fitted.slice(i, i + batchSize);
    // Each input is the pair (question, passage), read by the model as one sequence.
    const inputs = tokenizer(batch.map(() => question), {
      text_pair: batch.map((p) => p.text),
      padding: true,
      truncation: true,
      max_length: maxLength,
    });
    const { logits } = await model(inputs);
    (logits.tolist() as number[][]).forEach((row, j) => (scores[batch[j]!.index] = row[0]!));
  }
  return scores;
}

/**
 * LangChain's hook for a reranker is a document compressor: ContextualCompressionRetriever gives
 * it the retrieved documents and the question, and it returns a shorter, better list.
 */
export class CrossEncoderReranker extends BaseDocumentCompressor {
  readonly info: RerankerInfo;
  readonly topN: number;
  readonly candidates: number;

  constructor(info: RerankerInfo, topN: number, candidates: number = config.rerankCandidates) {
    super();
    this.info = info;
    this.topN = topN;
    this.candidates = candidates;
  }

  async compressDocuments(documents: DocumentInterface[], question: string): Promise<DocumentInterface[]> {
    const candidates = documents.slice(0, this.candidates);
    const scores = await score(this.info, question, candidates.map((d) => d.pageContent));
    return candidates
      .map((doc, i) => ({ ...doc, metadata: { ...doc.metadata, rerankScore: scores[i]!, fusedRank: i + 1 } }))
      .sort((a, b) => b.metadata.rerankScore - a.metadata.rerankScore)
      .slice(0, this.topN);
  }
}
