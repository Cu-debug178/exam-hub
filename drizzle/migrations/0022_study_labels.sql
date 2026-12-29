CREATE TABLE IF NOT EXISTS study_labels (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);

CREATE TABLE IF NOT EXISTS study_label_links (
  user_id INTEGER NOT NULL,
  label_id TEXT NOT NULL,
  bank_id TEXT NOT NULL,
  qid TEXT NOT NULL,
  PRIMARY KEY (user_id, label_id, bank_id, qid),
  FOREIGN KEY (user_id, label_id) REFERENCES study_labels(user_id, id) ON DELETE CASCADE
);
