# Store snapshot

A new database starts with the store snapshot: every source's pages and chunks with their embeddings, and nothing else (no users, keys, OAuth data or ingestion history). Loading it records one run per source, shown with "snapshot" in the By column. See "Store snapshot" in the repository's README.

- The server loads `store.jsonl.gz` from this folder if it's here, and otherwise downloads the one published with the repository's `store-snapshot` release (`STORE_SNAPSHOT_URL`).
- `npm run export-snapshot` writes it here from the store the server uses; the README says how to publish it.
- `npm run load-snapshot` loads it into an existing store's sources that have no pages yet.

The file is gitignored: at 34 MB, every new snapshot would stay in the repository's history.
