// worker.js - exécutant du navigateur, commun aux TD et aux bacs à sable. Web Worker
// classique (sql.js n'est pas un module), créé avec, pour nom, le module qui traite les
// messages : new Worker("js/worker.js", { name: "serve-td.js" }).
/* global importScripts, initSqlJs */

importScripts("../vendor/sqljs/sql-wasm.js");
const ready = Promise.all([
  import("./" + self.name),
  initSqlJs({ locateFile: (f) => new URL("../vendor/sqljs/" + f, self.location.href).href }),
]).then(([m, SQL]) => m.serve(SQL));

self.onmessage = async ({ data: { id, ...message } }) => {
  try {
    self.postMessage({ ...await (await ready)(message), id });
  } catch (e) {
    self.postMessage({ id, failure: String(e?.message ?? e) });
  }
};
