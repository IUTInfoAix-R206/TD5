// engine-client.js - côté page : mêmes fonctions que engine.js, mais asynchrones et exécutées
// à part (interruptible.js). Une requête trop longue renvoie { error, interrupted: true }.
// evaluate / execute / tryRun : l'évaluateur (evaluator.js), exécuté (et noté) dans l'exécutant.

import { interruptible, interruptedMessage } from "./interruptible.js";
import { failedRun, failedPart } from "./evaluator.js";

const LOADING = { error: "Le moteur SQL est encore en cours de chargement : réessayez dans un instant." };
const NO_SCHEMA = { tables: [], columns: {}, allColumns: [] };
const spawnWorker = () => new Worker("js/worker.js", { name: "serve-td.js" });

let runner = null, schema = null, limit;

// database : { schemaFile, insertFile, oracleFile?, catalog?, mode? } de questions.json.
export async function initEngine(database, options = {}) {
  limit = options.limit;
  schema = null;
  // L'exécutant n'est pas au même endroit que la page : adresses absolues.
  const url = (file) => file && new URL(file, globalThis.document?.baseURI).href;
  const files = { schemaFile: url(database.schemaFile), insertFile: url(database.insertFile), oracleFile: url(database.oracleFile),
    mode: database.mode ?? "sql", catalog: database.catalog ?? null };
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

// Exécute et note une réponse : verdict { state, detail } (voir evaluator.js).
export async function evaluate(question, input, prereqs) {
  if (!schema) return failedRun(question, LOADING.error);
  const reply = await runner.call({ type: "evaluate", args: [question, input, prereqs] });
  return reply ? reply.result : failedRun(question, interruptedMessage(limit), true);
}

// Exécute une partie de la réponse, sans la noter ; lève une erreur comme evaluator.execute.
export async function execute(question, part, prereqs) {
  if (!schema) return failedPart(question, LOADING.error);
  const reply = await runner.call({ type: "execute", args: [question, part, prereqs] });
  if (!reply) return failedPart(question, interruptedMessage(limit), true);
  if (reply.error) throw new Error(reply.error);
  return reply.result;
}
// Terrain d'essai : exécute un texte sans le noter (algèbre compilée dans l'exécutant).
// → { result, sql } (voir evaluator.js).
export async function tryRun(text) {
  if (!schema) return { result: LOADING, sql: null };
  const reply = await runner.call({ type: "try", args: [text] });
  return reply ? reply.result : { result: { error: interruptedMessage(limit), interrupted: true }, sql: null };
}
export const runSession = (...args) => ask("session", args);
export const getSchema = () => schema ?? NO_SCHEMA;
export const closeEngine = () => runner?.close();
