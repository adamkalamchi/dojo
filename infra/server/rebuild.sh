#!/bin/bash
# Build a fresh index beside the live one, from the archive, with the current import (docs/sources.md).
# The live service keeps serving throughout; swap.sh switches over once the new index is checked.
#   infra/server/ssm.sh 'nohup bash /opt/dojo/current/infra/server/rebuild.sh > /var/lib/dojo/rebuild.log 2>&1 &'
# Costs nothing: vectors already paid for come back from the archive.
set -euo pipefail
NEXT=dojo_next
R=/opt/dojo/current
URL="postgresql:///$NEXT?host=/var/run/postgresql"
as_dojo() { sudo -u dojo env DATABASE_URL="$URL" DOJO_HOME=/var/lib/dojo DOJO_SSM_SECRETS=1 AWS_REGION=us-east-1 NODE_OPTIONS=--max-old-space-size=6144 /opt/node/bin/node "$@"; }
say() { echo "$(date -u +%FT%TZ) $*"; }
cd /tmp
say "fresh database $NEXT"
sudo -u postgres dropdb --if-exists "$NEXT"
sudo -u postgres createdb -O dojo "$NEXT"
sudo -u postgres psql -q -d "$NEXT" -c 'create extension vector' -c 'create extension pg_prewarm'
cd "$R"
as_dojo --input-type=module -e "const { openSql } = await import('./src/index/db.ts'); await (await openSql('')).close();"
sudo -u postgres psql -q -d "$NEXT" -c 'alter table embeddings add column if not exists v vector(512)'
say "people keep their ids (summaries and links point at them)"
cd /tmp && sudo -u postgres pg_dump --data-only -t people -t person_ids -t person_redirects dojo | sudo -u postgres psql -q -d "$NEXT" && cd "$R"
say "derive everything from the archive"
as_dojo src/cli.ts derive --full | awk 'NR % 50 == 0'
say "common words for search, and vectors for any text new since the archive's"
as_dojo --input-type=module -e "const { loadSsmSecrets } = await import('./src/secrets.ts'); await loadSsmSecrets(); const { openSql } = await import('./src/index/db.ts'); const { refreshLexicon } = await import('./src/index/lexicon.ts'); const { embedAll } = await import('./src/index/embed-job.ts'); const s = await openSql(''); console.log('lexicon', await refreshLexicon(s)); try { console.log('embedded', JSON.stringify(await embedAll(s, '/var/lib/dojo/archive', '/var/lib/dojo', () => {}))); } catch (e) { console.log('embedding stopped:', e.message); } await s.close();"
say "vector index"
as_dojo --input-type=module -e "const { openSql } = await import('./src/index/db.ts'); const { ensureVectorIndex } = await import('./src/index/embeddings.ts'); const s = await openSql(''); await ensureVectorIndex(s); await s.close();"
sudo -u postgres psql -q -d "$NEXT" -c 'vacuum analyze'
say "done"
sudo -u postgres psql -d "$NEXT" -Atc "select 'turns', count(*) from turns union all select 'sessions', count(*) from sessions union all select 'vectors', count(*) from embeddings"
