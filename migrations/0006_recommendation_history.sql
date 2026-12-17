CREATE TABLE recommendations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  instrument TEXT NOT NULL CHECK (instrument = 'GBP/USD'),
  direction TEXT NOT NULL CHECK (direction IN ('BUY', 'SELL')),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'PENDING', 'INVALIDATED', 'EXPIRED', 'BLOCKED_BY_RISK')),
  setup_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  invalidated_at TEXT,
  expired_at TEXT,
  confidence INTEGER NOT NULL CHECK (confidence BETWEEN 0 AND 100),
  entry_price REAL,
  entry_low REAL,
  entry_high REAL,
  stop_loss REAL,
  take_profit_1 REAL,
  take_profit_2 REAL,
  take_profit_3 REAL,
  risk_reward REAL,
  market_price_at_generation REAL,
  latest_market_price REAL,
  snapshot_json TEXT NOT NULL
);

CREATE INDEX idx_recommendations_user_created
  ON recommendations(user_id, created_at DESC, id DESC);

CREATE INDEX idx_recommendations_user_setup
  ON recommendations(user_id, setup_key, created_at DESC);
