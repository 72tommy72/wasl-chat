# ADR-0007: Search in PostgreSQL with trigram indexes, behind an interface

- Status: Accepted
- Date: 2026-10-01
- Phase: 13

## Context

Users need three searches:

- messages in their own conversations;
- people, to start a conversation;
- their own conversations, by group title or contact name.

Content is multilingual, Arabic included. Users expect substring matches ("found it in the
middle of a word"), not only whole-word matches.

The options were:

- PostgreSQL full-text search (`tsvector`). It is language-specific: stemming dictionaries are
  needed, and there is no good built-in Arabic configuration. It matches words, not substrings.
- A search engine (OpenSearch, Meilisearch). Ranking and typo tolerance are excellent, but it is
  another stateful cluster to run. Its index also has to stay consistent with permissions,
  deletions and disappearing messages.
- **`pg_trgm` + `ILIKE`.** Substring matching works for any script, is served by GIN indexes
  already created in Phase 1, and runs inside the same transactional database as the data.

## Decision

- The `SearchService` interface, with the `PostgresSearchService` implementation.
- **Visibility is part of the query, not a filter applied afterwards:**
  - messages are joined with the caller's memberships;
  - deleted, expired and SYSTEM entries are excluded;
  - people with a block relation to the caller, and deactivated or suspended accounts, are
    excluded.
  - A different engine must apply the same rules (tested in `search.e2e-spec.ts`).
- **Input is literal:**
  - `%`, `_` and `\` are escaped, and the query is always a bound parameter;
  - it is NFC-normalised, with whitespace collapsed;
  - it is at most 100 characters.
- **Minimum length:** 3 characters for global message search, where trigrams need 3 to use the
  index; 2 within one conversation, which is already a narrow scan; 2 for people and
  conversations.
- **Ordering:**
  - messages: newest first, keyset-paginated on `(created_at, id)`;
  - people: exact username first, then trigram similarity of the display name;
  - conversations: most recently active first.
- Search endpoints share a per-user rate limit (60 per minute), which also slows user
  enumeration.

## Consequences

- There is no relevance ranking, stemming, typo tolerance, or diacritics folding. Arabic with
  tashkeel does not match the same word without it; an `unaccent`-style normalisation column
  would fix that.
- Write cost: every message insert updates the trigram GIN index. GIN's pending list absorbs
  bursts, and Phase 18 measures the effect.
- Moving to a search engine means implementing `SearchService` against it, plus indexing jobs
  driven by the existing domain events (`message.created/updated/deleted`). No caller changes.
