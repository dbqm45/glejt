/**
 * The database schema, as a list of steps. A step is never edited once it has
 * been released: changes are added as new steps at the end.
 *
 * Text is stored as `text COLLATE "C"`, so that it compares byte by byte.
 * Timestamps are ISO 8601 in UTC and sort correctly that way. JSON is stored
 * as text rather than `jsonb`, because what is hashed must come back exactly
 * as it went in, and `jsonb` normalizes numbers and rejects some strings.
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE glejt_executions (
    tenant_id      text COLLATE "C" NOT NULL,
    execution_id   text COLLATE "C" NOT NULL,
    state          text COLLATE "C" NOT NULL,
    rev            integer NOT NULL,
    created_at     text COLLATE "C" NOT NULL,
    updated_at     text COLLATE "C" NOT NULL,
    expires_at     text COLLATE "C",
    deadline_at    text COLLATE "C",
    evidence_count integer NOT NULL,
    record         text NOT NULL,
    PRIMARY KEY (tenant_id, execution_id)
  );

  -- Only unfinished executions are ever searched for, and they are few.
  CREATE INDEX glejt_executions_unfinished
    ON glejt_executions (state, created_at)
    WHERE state IN ('proposed', 'awaiting_approval', 'authorized', 'executing');

  CREATE TABLE glejt_idempotency (
    tenant_id     text COLLATE "C" NOT NULL,
    capability    text COLLATE "C" NOT NULL,
    key_hash      text COLLATE "C" NOT NULL,
    execution_id  text COLLATE "C" NOT NULL,
    action_digest text COLLATE "C",
    status        text COLLATE "C" NOT NULL,
    PRIMARY KEY (tenant_id, capability, key_hash)
  );

  -- One row per evidence record: the ledger entry and the record it stands for.
  CREATE TABLE glejt_ledger (
    tenant_id    text COLLATE "C" NOT NULL,
    seq          bigint NOT NULL,
    entry        text NOT NULL,
    root_hash    text COLLATE "C" NOT NULL,
    execution_id text COLLATE "C" NOT NULL,
    evidence_seq integer NOT NULL,
    record_id    text COLLATE "C" NOT NULL,
    salt         text COLLATE "C" NOT NULL,
    record       text NOT NULL,
    PRIMARY KEY (tenant_id, seq),
    UNIQUE (tenant_id, execution_id, evidence_seq)
  );

  -- Where each tenant's ledger ends. Locking this row is what puts writers in a line.
  CREATE TABLE glejt_ledger_heads (
    tenant_id  text COLLATE "C" PRIMARY KEY,
    size       bigint NOT NULL,
    last_entry text,
    peaks      text NOT NULL,
    root_hash  text COLLATE "C" NOT NULL
  );

  CREATE TABLE glejt_checkpoints (
    tenant_id text COLLATE "C" NOT NULL,
    size      bigint NOT NULL,
    root_hash text COLLATE "C" NOT NULL,
    note      text NOT NULL,
    PRIMARY KEY (tenant_id, size)
  );
  `,
];
