// The model card's example for ms-marco-MiniLM-L-6-v2: the first pair should score far higher.
import { AutoModelForSequenceClassification, AutoTokenizer } from '@huggingface/transformers';
import { getReranker, score } from '../src/rerank.ts';
const q = 'How many people live in Berlin?';
const p = ['Berlin has a population of 3,520,031 registered inhabitants in an area of 891.82 square kilometers.', 'New York City is famous for the Metropolitan Museum of Art.'];
for (const name of process.argv.slice(2)) {
  console.log(name, 'score():', (await score(getReranker(name), q, p)).map((x) => x.toFixed(2)));
  const info = getReranker(name);
  const tok = await AutoTokenizer.from_pretrained(info.model);
  const model = await AutoModelForSequenceClassification.from_pretrained(info.model, { dtype: info.dtype });
  const inputs = tok([q, q], { text_pair: p, padding: true, truncation: true });
  console.log('  direct:', (await model(inputs)).logits.tolist(), 'inputs:', Object.keys(inputs));
  console.log('  decoded:', tok.decode(inputs.input_ids.tolist()[0]));
}
