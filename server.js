// Local dev server: node server.js  (PORT env, default 8787)
const http = require('http');
const handler = require('./lib/app');
const port = process.env.PORT || 8787;
http.createServer(handler).listen(port, () => {
  console.log(`pdf-sign-server listening on http://localhost:${port}`);
});
