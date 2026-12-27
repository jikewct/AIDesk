-- Disposable read models. The journal remains authoritative.
CREATE TABLE IF NOT EXISTS ai_created(sid TEXT PRIMARY KEY,created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ai_checkpoint(sid TEXT PRIMARY KEY,generation TEXT NOT NULL,seq INTEGER NOT NULL,checkpoint TEXT);
CREATE TABLE IF NOT EXISTS ai_turn(sid TEXT,no INTEGER,id TEXT,body TEXT,PRIMARY KEY(sid,no),UNIQUE(sid,id));
CREATE TABLE IF NOT EXISTS ai_item(sid TEXT,n INTEGER,ord INTEGER,body TEXT,PRIMARY KEY(sid,ord));
CREATE INDEX IF NOT EXISTS ai_item_page ON ai_item(sid,n,ord);
CREATE TABLE IF NOT EXISTS ai_content(sid TEXT,ord INTEGER,pos INTEGER,data BLOB,PRIMARY KEY(sid,ord,pos));
CREATE TABLE IF NOT EXISTS ai_change(sid TEXT,seq INTEGER,body TEXT,PRIMARY KEY(sid,seq));
CREATE TABLE IF NOT EXISTS ai_origin(sid TEXT,n INTEGER,kind TEXT,origin INTEGER,ord INTEGER,PRIMARY KEY(sid,n,kind,origin));
CREATE INDEX IF NOT EXISTS ai_recent ON ai_sessions(hidden,updated_at DESC,id);
CREATE INDEX IF NOT EXISTS ai_project_recent ON ai_sessions(project_id,hidden,updated_at DESC,id);
