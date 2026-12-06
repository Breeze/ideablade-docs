# Store snapshot

`store.jsonl.gz` here is a snapshot of the store: every source's pages and chunks with their embeddings, and nothing else (no users, keys, OAuth data or ingestion history). Loading it records one run per source, shown with "snapshot" in the By column. A new database loads it on its first start, so the sources can be searched at once instead of after hours of embedding. See "Store snapshot" in the repository's README.

- `npm run export-snapshot` writes it from the store the server uses.
- `npm run load-snapshot` loads it into an existing store's sources that have no pages yet.

The file is gitignored: at about 40 MB, every new snapshot would stay in the repository's history.
