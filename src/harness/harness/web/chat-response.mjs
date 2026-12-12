const contentType = 'application/x-ndjson';

export function chatResponse(req, res, sendJson) {
  const streaming = req.headers.accept?.split(',').some(value => value.trim() === contentType);
  let started = false;
  function progress(stage) {
    if (!streaming || res.destroyed) return;
    if (!started) {
      started = true;
      res.writeHead(200, { 'Content-Type': contentType + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    }
    res.write(JSON.stringify({ type: 'progress', stage }) + '\n');
  }
  function finish(status, body) {
    if (res.destroyed) return;
    if (!started) return sendJson(res, status, body);
    res.end(JSON.stringify({ type: status < 400 ? 'result' : 'error', status, body }) + '\n');
  }
  return { progress, finish };
}
