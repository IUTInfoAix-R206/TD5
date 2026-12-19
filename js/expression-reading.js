// expression-reading.js - Lecture d'une expression : l'arbre d'une portion [start, end[ d'un texte SQL.
// Complète la Lecture d'une requête (query-reading.js), qui s'arrête aux éléments du SELECT.
//
// readExpression(text, start, end), text : jetons (SqlTokens, sql-tokens.js) → { kind, start, end, parenthesized, … } :
//   "null" | "clock" (SYSDATE, CURRENT_DATE) | "date" (DATE '…')
//   "number" { text } | "string" { value, national } | "name" (colonne, qualifiée ou non)
//   "concat" { operands } | "arithmetic" { operands, operators } | "sign" { sign, operand }
//   "case" { results } | "cast" { operand, type: [start, end[ } | "subquery"
//   "call" { name, args, windowed }
//   "modified" { word, operand }   argument précédé de DISTINCT / ALL ou suivi de IGNORE / RESPECT NULLS
//   "unknown"                      forme que la Lecture ne connaît pas : jamais une erreur
export function readExpression(text, start, end) {
  const node = (kind, more = {}) => ({ kind, start, end, parenthesized, ...more });
  const read = (a, b) => readExpression(text, a, b);
  const readAll = (ranges) => ranges.map(([a, b]) => read(a, b));

  let parenthesized = false;
  while (text.isOp(start, "(") && text.matchParen(start, end) === end - 1) {
    start++; end--;
    parenthesized = true;
  }
  if (start >= end) return node("unknown");

  const concat = splitAt(text, start, end, ["||"]);
  if (concat.operators.length) return node("concat", { operands: readAll(concat.ranges) });
  const sum = splitAt(text, start, end, ["+", "-", "*", "/"]);
  if (sum.operators.length) return node("arithmetic", { operands: readAll(sum.ranges), operators: sum.operators });
  if (end - start >= 2 && text.isOp(start, "+", "-")) {
    return node("sign", { sign: text.t[start].text, operand: read(start + 1, end) });
  }

  const first = text.t[start];
  if (end - start === 1) {
    if (first.kind === "num") return node("number", { text: first.text });
    if (first.kind === "str") return node("string", stringValue(first.text));
    if (text.isWord(start, "NULL")) return node("null");
    if (text.isWord(start, "SYSDATE", "CURRENT_DATE")) return node("clock");
    return node(["id", "qid"].includes(first.kind) ? "name" : "unknown");
  }
  if (end - start === 2 && text.isWord(start, "DATE") && text.t[start + 1].kind === "str") return node("date");
  if (end - start === 3 && text.isOp(start + 1, ".")) return node("name");
  if (text.isWord(start, "SELECT", "WITH")) return node("subquery");
  if (text.isWord(start, "CASE")) {
    const results = caseResults(text, start, end);
    return results ? node("case", { results: readAll(results) }) : node("unknown");
  }
  return first.kind === "id" && text.isOp(start + 1, "(") ? readCall() : node("unknown");

  function readCall() {
    const close = text.matchParen(start + 1, end);
    if (close === null) return node("unknown");
    const over = text.isWord(close + 1, "IGNORE", "RESPECT") ? close + 3 : close + 1;
    const windowed = over < end && text.isWord(over, "OVER") && text.matchParen(over + 1, end) === end - 1;
    if (close !== end - 1 && !windowed) return node("unknown");
    const name = first.upper;
    const args = text.splitTop(start + 2, close).filter(([a, b]) => a < b);
    if (name === "CAST") {
      const as = args.length === 1 ? lastAtTop(text, ...args[0], "AS") : null;
      return as === null ? node("unknown") : node("cast", { operand: read(args[0][0], as), type: [as + 1, args[0][1]] });
    }
    if (name === "TRIM" && args.length === 1) {
      const from = firstAtTop(text, ...args[0], "FROM");   // TRIM([mode] [c] FROM texte)
      if (from !== null) args[0] = [from + 1, args[0][1]];
    }
    return node("call", { name, args: args.map(readArgument), windowed });
  }

  function readArgument([a, b]) {
    if (b - a > 1 && text.isWord(a, "DISTINCT", "ALL")) {
      return { kind: "modified", word: text.t[a].upper, operand: read(a + 1, b), start: a, end: b };
    }
    if (b - a > 2 && text.isWord(b - 1, "NULLS") && text.isWord(b - 2, "IGNORE", "RESPECT")) {
      return { kind: "modified", word: "NULLS", operand: read(a, b - 2), start: a, end: b };
    }
    return read(a, b);
  }
}

// Positions de [start, end[ hors de toute parenthèse et de tout CASE … END.
function* topLevel(text, start, end) {
  for (let m = start, depth = 0; m < end; m++) {
    if (text.isOp(m, ")") || text.isWord(m, "END")) depth--;
    if (depth === 0) yield m;
    if (text.isOp(m, "(") || text.isWord(m, "CASE")) depth++;
  }
}
const firstAtTop = (text, start, end, word) => topLevel(text, start, end).find((m) => text.isWord(m, word)) ?? null;
const lastAtTop = (text, start, end, word) => [...topLevel(text, start, end)].findLast((m) => text.isWord(m, word)) ?? null;

// Opérandes et opérateurs du premier niveau ; un signe en tête d'opérande n'est pas un opérateur.
function splitAt(text, start, end, signs) {
  const ranges = [], operators = [];
  let from = start;
  for (const m of topLevel(text, start, end)) {
    if (m === from || !text.isOp(m, ...signs)) continue;
    ranges.push([from, m]);
    operators.push(text.t[m].text);
    from = m + 1;
  }
  return { ranges: [...ranges, [from, end]], operators };
}

// Valeurs rendues par CASE … END (THEN et ELSE), ou null si la portion n'est pas un seul CASE.
function caseResults(text, start, end) {
  const inside = [...topLevel(text, start + 1, end)];
  if (!text.isWord(end - 1, "END")) return null;
  const marks = inside.filter((m) => text.isWord(m, "WHEN", "THEN", "ELSE"));
  return marks.flatMap((m, i) => (text.isWord(m, "WHEN") ? [] : [[m + 1, marks[i + 1] ?? end - 1]]));
}

function stringValue(literal) {
  const national = /^[Nn]/.test(literal);
  return { national, value: literal.slice(national ? 2 : 1, -1).replace(/''/g, "'") };
}
