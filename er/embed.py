# The open embedding model on the server itself (src/llm/embed.ts): one JSON line of texts in, one line of vectors out,
# the model loaded once from the image; `--fetch <dir>` downloads it there (the image build, deploy and CI). nomic-embed-text-v1.5 (Apache 2.0), cut to 512 dimensions as its makers do
# (layer norm, then truncate, then unit length).
import json
import sys

import numpy as np
from fastembed import TextEmbedding

DIMS = 512
fetch = sys.argv[1] == '--fetch'
model = TextEmbedding('nomic-ai/nomic-embed-text-v1.5', cache_dir=sys.argv[-1], local_files_only=not fetch)
if fetch:
    sys.exit(0)
# On one processor a text of this size takes about a second; past it, time grows with the square of its length. Cut here,
# by character: a cut in Node, by UTF-16 unit, could split an emoji, and half of one stops the tokenizer and this process.
CHARS = 2000
for line in sys.stdin:
    v = np.array(list(model.embed([t[:CHARS] for t in json.loads(line)])))
    v = (v - v.mean(axis=1, keepdims=True)) / np.sqrt(v.var(axis=1, keepdims=True) + 1e-5)
    v = v[:, :DIMS]
    v /= np.linalg.norm(v, axis=1, keepdims=True)
    print(json.dumps(np.round(v, 6).tolist()), flush=True)
