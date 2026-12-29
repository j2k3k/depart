# Third-Party Licenses & Notices

Depart's original source code and assets are licensed under the MIT License (see [LICENSE](LICENSE)).
The following bundled assets and third-party dependencies remain subject to their respective upstream terms.

## Bundled Tokenizer Files (`server/tokenizers/`)

These SentencePiece vocabulary files are bundled solely for local offline prompt token sizing and are **excluded** from the MIT License:

- **`server/tokenizers/gemma.model`** — Subject to the Google Gemma Terms of Use (<https://ai.google.dev/gemma/terms>).
- **`server/tokenizers/llama.model`** — Subject to the Meta Llama Community License (<https://www.llama.com/llama-downloads/>).

If you redistribute Depart, you must preserve these notices and comply with the upstream terms for any bundled tokenizer files you include (or remove them; Depart falls back cleanly to a byte-length estimate or your local LLM server's token counter when tokenizer files are absent).

## Runtime npm Dependencies

All runtime dependencies declared in `package.json` use permissive open-source licenses:

- **`express`** (`^4.21.2`) — MIT License
- **`@agnai/sentencepiece-js`** (`^1.0.2`) — Apache-2.0 License
- **`sanitize-filename`** (`^1.6.3`) — WTFPL OR ISC License

See `package-lock.json` for the complete transitive dependency tree and per-package SPDX license metadata.
