-- EssayMaster P2：远程 MCP OAuth 2.1 动态客户端注册与授权持久化（纯 D1 实现，无需 KV）

CREATE TABLE oauth_clients (
  client_id                  TEXT PRIMARY KEY,
  client_secret_hash         TEXT,
  client_name                TEXT NOT NULL,
  redirect_uris              TEXT NOT NULL DEFAULT '[]',
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none'
                             CHECK (token_endpoint_auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
  client_uri                 TEXT,
  created_at                 TEXT NOT NULL
);

CREATE TABLE oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  client_name    TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope          TEXT NOT NULL DEFAULT 'mcp',
  resource       TEXT,
  expires_at     TEXT NOT NULL,
  used_at        TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX idx_oauth_codes_expires ON oauth_codes (expires_at);

CREATE TABLE oauth_grants (
  id                 TEXT PRIMARY KEY,
  client_id          TEXT NOT NULL,
  client_name        TEXT NOT NULL,
  scope              TEXT NOT NULL DEFAULT 'mcp',
  resource           TEXT,
  access_token_hash  TEXT NOT NULL UNIQUE,
  access_expires_at  TEXT NOT NULL,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  refresh_expires_at TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  last_used_at       TEXT,
  revoked_at         TEXT
);
CREATE INDEX idx_oauth_grants_client ON oauth_grants (client_id);
