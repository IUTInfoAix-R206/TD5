// oracle-aggregates.js - agrégat là où Oracle teste les lignes une à une (WHERE, ON, GROUP BY) : ORA-00934.
//
// checkAggregates(checker) : contrôle strict (checkOracle). Oracle refuse l'agrégat avant tout nom inconnu et
// tout type mal comparé ; le contrôle passe donc avant ceux-là.
// groupFunctionNotAllowed, windowNotAllowed : les deux messages, que reprend error-explain.js.
// Tests : scripts/test-error-explain.mjs ; sous Oracle, sonde de verify-oracle-session.
import { AGGREGATES } from "./oracle-functions.js";

const NOT_ALLOWED = "ORA-00934: group function is not allowed here";
const ROW_CLAUSES = { WHERE: "WHERE", ON: "ON", GROUP: "GROUP BY", START: "START WITH", CONNECT: "CONNECT BY", SET: "SET" };

export function checkAggregates(checker) {
  const { t } = checker;
  for (let k = 0; k + 1 < t.length; k++) {
    if (t[k].kind !== "id" || !AGGREGATES.has(t[k].upper) || !checker.isOp(k + 1, "(") || checker.isOp(k - 1, ".")) continue;
    const select = checker.reading().selectOf(k);
    const clause = select && clauseOf(select, k);
    if (!["WHERE", "ON", "GROUP"].includes(clause) || mayBelongOutside(checker, select)) continue;
    const close = checker.matchParen(k + 1, t.length);
    return close !== null && checker.isWord(close + 1, "OVER") ? windowNotAllowed(t[k].upper, clause)
      : groupFunctionNotAllowed(t[k].text, clause);
  }
  return null;
}

// Clause de la requête select qui contient la position k : "SELECT", "FROM", "ON", "WHERE", "GROUP"…
export function clauseOf(select, k) {
  if (select.ons.some(([a, b]) => k >= a && k < b)) return "ON";
  const before = Object.entries(select.clauses).filter(([, at]) => at < k).sort((a, b) => b[1] - a[1]);
  return before.length ? before[0][0] : "SELECT";
}

// L'agrégat d'une sous-requête peut porter sur les groupes d'une requête englobante, si la sous-requête est
// dans son SELECT, son HAVING ou son ORDER BY : Oracle l'admet (HAVING 1 = (SELECT … WHERE MIN(x.k) = 1)).
// SQLite, lui, refuse cette forme : error-explain.js rend alors ORA-00934 (écart connu).
function mayBelongOutside(checker, select) {
  for (let inner = select; ;) {
    const outer = checker.reading().selectOf(inner.k);
    if (!outer) return false;
    const clause = clauseOf(outer, inner.k);
    if (clause === "FROM") return false;
    if (["SELECT", "HAVING", "ORDER"].includes(clause)) return true;
    inner = outer;
  }
}

export function groupFunctionNotAllowed(fn, clause) {
  if (clause === "GROUP") {
    return `${NOT_ALLOWED} - GROUP BY définit les groupes avant tout calcul : il porte sur des colonnes, pas sur ` +
      "COUNT, SUM… (ni sur l'alias d'un agrégat).";
  }
  const where = clause === "ON" ? "ON" : "WHERE";
  return `${NOT_ALLOWED} - ${where} teste les lignes une à une, avant tout calcul d'agrégat : ${fn}(…) n'y a ` +
    `pas de sens. Comparez à une sous-requête (… = (SELECT ${fn}(…) FROM …)) ou, pour une condition ` +
    "sur des groupes, utilisez HAVING après GROUP BY.";
}

// Fonction analytique dans une clause qui lit les lignes ; null si la clause l'admet.
export function windowNotAllowed(name, clause) {
  if (!(clause in ROW_CLAUSES)) return null;
  const call = `${name}(…) OVER (…)`, where = ROW_CLAUSES[clause];
  const head = AGGREGATES.has(name) ? NOT_ALLOWED : "ORA-30483: window  functions are not allowed here";
  return `${head} - ${call} se calcule sur les lignes du résultat, après ${where === "SET" ? "la lecture des lignes" : where} : ` +
    "il n'a sa place que dans le SELECT et l'ORDER BY. Calculez-le dans une sous-requête du FROM " +
    `(SELECT …, ${call} AS x FROM …), puis filtrez sur x au-dessus.`;
}
