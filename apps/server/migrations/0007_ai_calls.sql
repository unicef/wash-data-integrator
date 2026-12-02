-- One row per request to the AI model provider (aiAudit.ts): who, which
-- feature, which model and host, tokens, the cost OpenRouter reports, whether
-- zero data retention was requested, and the outcome. No prompt or response
-- text: agent transcripts are in app.agent_sessions. Rows outlive the user
-- they name, so an audit trail survives account deletion.
CREATE TABLE app.ai_calls (
  id bigserial PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  user_id uuid REFERENCES app.users(id) ON DELETE SET NULL,
  feature text NOT NULL,
  session_id uuid,
  provider text NOT NULL,
  model text NOT NULL,
  routed_to text,
  input_tokens integer,
  output_tokens integer,
  cached_input_tokens integer,
  cost_usd numeric(14, 8),
  zdr boolean NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('ok', 'error')),
  error text,
  duration_ms integer NOT NULL
);

CREATE INDEX ai_calls_created_idx ON app.ai_calls (created_at DESC);
