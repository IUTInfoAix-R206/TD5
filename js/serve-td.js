// serve-td.js - côté exécutant (worker.js) : le moteur des TD (engine.js) et l'évaluateur
// (evaluator.js) pilotés par messages. Une réponse est exécutée ET notée ici, sous la même
// limite de temps.

import { initEngine, initSession, runQuery, runSession, getSchema } from "./engine.js";
import { makeEvaluator } from "./evaluator.js";

export function serve(SQL) {
  let evaluator = null;
  return async ({ type, database, args }) => {
    if (type === "query") return { result: runQuery(...args) };
    if (type === "session") return { result: runSession(...args) };
    if (type === "evaluate") return { result: await evaluator.evaluate(...args) };
    if (type === "try") return { result: await evaluator.tryRun(...args) };
    if (type === "execute") {
      try {
        return { result: await evaluator.execute(...args) };
      } catch (e) {
        return { error: String(e && e.message || e) };
      }
    }
    await initEngine(database.schemaFile, database.insertFile, SQL);
    if (database.oracleFile) await initSession(database.oracleFile);
    evaluator = makeEvaluator({ engine: { runQuery, runSession }, mode: database.mode, catalog: database.catalog });
    return { schema: getSchema() };
  };
}
