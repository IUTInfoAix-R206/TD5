// engine-client.js - côté page : mêmes fonctions que engine.js, mais asynchrones et exécutées
// à part (interruptible.js). Une requête trop longue renvoie { error, interrupted: true }.

import { interruptible, interruptedMessage } from "./interruptible.js";

const LOADING = { error: "Le moteur SQL est encore en cours de chargement : réessayez dans un instant." };
const NO_SCHEMA = { tables: [], columns: {}, allColumns: [] };
const spawnWorker = () => new Worker("js/worker.js", { name: "serve-td.js" });

let runner = null, schema = null, limit;

// database : { schemaFile, insertFile, oracleFile? } de questions.json.
export async function initEngine(database, options = {}) {
  limit = options.limit;
  schema = null;
  // L'exécutant n'est pas au même endroit que la page : adresses absolues.
  const url = (file) => file && new URL(file, globalThis.document?.baseURI).href;
  const files = { schemaFile: url(database.schemaFile), insertFile: url(database.insertFile), oracleFile: url(database.oracleFile) };
  runner = interruptible({ spawn: spawnWorker, ...options, opening: () => ({ type: "open", database: files }),
    onOpen: (reply) => { schema = reply.schema; } });
  await runner.open();
}

async function ask(type, args) {
  if (!schema) return LOADING;
  const reply = await runner.call({ type, args });
  return reply ? reply.result : { error: interruptedMessage(limit), interrupted: true };
}

export const runQuery = (...args) => ask("query", args);
export const runSession = (...args) => ask("session", args);
export const getSchema = () => schema ?? NO_SCHEMA;
export const closeEngine = () => runner?.close();
