-- Temporary tables keep this measurement independent of any installed hub.
CREATE TEMP TABLE sessions (id text PRIMARY KEY, owner text, status text, mode text,
    model_launch text);
CREATE TEMP TABLE permission_requests (session_id text, owner text, decision text, approval_start text);
INSERT INTO sessions SELECT i::text,'owner','Running','Interactive','current' FROM generate_series(1,1000) i;
INSERT INTO permission_requests SELECT (i%1000+1)::text,'owner','allow','previous' FROM generate_series(1,200000) i;
INSERT INTO permission_requests SELECT i::text,'owner',NULL,'current' FROM generate_series(1,50) i;
ANALYZE sessions;
ANALYZE permission_requests;
PREPARE pending(text[]) AS
SELECT DISTINCT p.session_id FROM permission_requests p
JOIN sessions s ON s.id=p.session_id AND s.owner=p.owner
WHERE p.session_id=ANY($1) AND p.decision IS NULL AND s.status='Running'
AND s.mode <> 'Scheduled' AND p.approval_start=NULLIF(s.model_launch,'');
EXPLAIN (ANALYZE, BUFFERS) EXECUTE pending('{1,2,3,4,5,6,7,8,9,10}');
\timing on
CREATE INDEX IF NOT EXISTS idx_permreq_pending ON permission_requests(session_id) WHERE decision IS NULL;
\timing off
EXPLAIN (ANALYZE, BUFFERS) EXECUTE pending('{1,2,3,4,5,6,7,8,9,10}');
DROP INDEX idx_permreq_pending;
INSERT INTO permission_requests SELECT (i%1000+1)::text,'owner','allow','previous' FROM generate_series(200001,2000000) i;
\timing on
CREATE INDEX IF NOT EXISTS idx_permreq_pending ON permission_requests(session_id) WHERE decision IS NULL;
\timing off
