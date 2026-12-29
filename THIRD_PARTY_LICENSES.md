# Third-Party Licenses & Notices

Depart's original source code and first-party assets are licensed under the MIT License (see [LICENSE](LICENSE)).
The bundled assets, icon sets, and third-party dependencies below remain subject to their respective upstream terms.

## Bundled Tokenizer Files (`server/tokenizers/`)

These unmodified SentencePiece vocabulary files are bundled solely for local offline prompt token sizing and are **excluded** from the MIT License. See [`server/tokenizers/NOTICE`](server/tokenizers/NOTICE) for required redistribution notices:

- **`server/tokenizers/llama.model`** -- Subject to the **Meta Llama 2 Community License** and Acceptable Use Policy ([`server/tokenizers/LLAMA2_LICENSE.txt`](server/tokenizers/LLAMA2_LICENSE.txt)). Llama 2 is licensed under the LLAMA 2 Community License, Copyright (c) Meta Platforms, Inc. All Rights Reserved.
- **`server/tokenizers/gemma.model`** -- Subject to the **Google Gemma Terms of Use** and Gemma Prohibited Use Policy ([`server/tokenizers/GEMMA_TERMS.txt`](server/tokenizers/GEMMA_TERMS.txt)). Gemma is provided under and subject to the Gemma Terms of Use found at <https://ai.google.dev/gemma/terms> (including the use restrictions in Section 3.2).

If you redistribute Depart, you must preserve [`server/tokenizers/NOTICE`](server/tokenizers/NOTICE) and the upstream license texts for any bundled tokenizer files you include -- or remove the `.model` files; Depart automatically falls back to a byte-length estimate or your local LLM server's token counter when tokenizer files are absent.

## Inline UI Icons (`web/index.html`, `web/js/finder.js`)

Toolbar and search icons in `web/index.html` and `web/js/finder.js` include inline SVG paths derived from the following permissively licensed icon libraries:

### Feather Icons (MIT License)

Copyright (c) 2013-2023 Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

### Lucide Icons (ISC License)

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part
of Feather (MIT). All other copyright (c) for Lucide are held by Lucide
Contributors 2022.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

## npm Dependencies (`package.json` & `package-lock.json`)

All direct and transitive dependencies in `package-lock.json` use permissive licenses (`MIT`, `Apache-2.0`, `BSD-3-Clause`, `ISC`, `WTFPL`), and `node_modules/` is excluded from release tarballs:

- **`express`** (`^4.21.2`, runtime) -- MIT License
- **`@agnai/sentencepiece-js`** (`^1.0.2`, runtime) -- Apache-2.0 License
- **`sanitize-filename`** (`^1.6.3`, runtime) -- WTFPL OR ISC License (includes transitive `truncate-utf8-bytes`, WTFPL, and `utf8-byte-length`, WTFPL OR MIT)
- **`acorn`** (`^8.14.0`, devDependency, used only by `tests/lint.mjs`) -- MIT License

See `package-lock.json` for the complete transitive dependency tree and per-package SPDX license metadata.

## External Tools & Model Weights (Not Bundled)

Depart does not bundle, link, or redistribute external AI engines, image generators, TTS servers, or model weights. When a user optionally installs or downloads them, they run as separate OS processes communicated with over local HTTP or stdin/stdout pipes and remain governed by their own upstream licenses:

- **LLM backends**: KoboldCpp (AGPL-3.0), Ollama (MIT), `llama-server` / llama.cpp (MIT), LM Studio (proprietary), and user-configured remote APIs.
- **Image & TTS tools**: `mflux` (MIT), `mlx` (MIT), `mlx-audio` (MIT), Kokoro-FastAPI (Apache-2.0), and Automatic1111 / Forge (AGPL-3.0).
- **Runtime & networking**: Node.js (MIT) and Tailscale.
- **Model weights**: User-downloaded `.gguf` and diffusion/TTS checkpoints from Hugging Face or local storage remain subject to each model's upstream license.

## File-Format Interoperability

Depart's MIT-licensed source independently implements readers and writers for standard community story, character card, lorebook, and save-file formats for user data portability -- including Character Card V2/V3 PNG metadata (`chara`, `ccv3`), lorebook JSON, story transcript `.jsonl`, and (via the optional MIT-licensed External Importers add-on) AI Dungeon, NovelAI (including `msgpackr`-compatible MIT record extension `0x72` wire decoding in `addons-src/importers/lib/msgpack-unpack.mjs`), and KoboldAI saves.
