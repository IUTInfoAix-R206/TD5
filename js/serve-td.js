// serve-td.js - côté exécutant (worker.js) : le moteur des TD (engine.js) piloté par messages.

import { initEngine, initSession, runQuery, runSession, getSchema } from "./engine.js";

export function serve(SQL) {
  return async ({ type, database, args }) => {
    if (type === "query") return { result: runQuery(...args) };
    if (type === "session") return { result: runSession(...args) };
    await initEngine(database.schemaFile, database.insertFile, SQL);
    if (database.oracleFile) await initSession(database.oracleFile);
    return { schema: getSchema() };
  };
}
