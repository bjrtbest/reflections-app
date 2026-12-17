-- Run each statement on its own in the Cloudflare D1 console.
CREATE TABLE spills (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, day TEXT NOT NULL, said_at TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, error TEXT, model TEXT, created_at TEXT NOT NULL);
CREATE TABLE items (id TEXT PRIMARY KEY, spill_id TEXT NOT NULL, user_id TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, time TEXT, part TEXT NOT NULL, themes TEXT NOT NULL, sort INTEGER NOT NULL, position INTEGER NOT NULL);
