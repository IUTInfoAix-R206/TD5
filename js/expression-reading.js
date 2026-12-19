// expression-reading.js - Lecture d'une expression : l'arbre d'une portion [start, end[ d'un texte SQL.
// Complète la Lecture d'une requête (query-reading.js), qui s'arrête aux éléments du SELECT.
//
// readExpression(text, start, end), text : jetons (SqlTokens, sql-tokens.js) → { kind, start, end, parentheses, … } :
//   (parentheses : nombre de parenthèses ôtées autour, start et end sont à l'intérieur)
//   "null" | "clock" (SYSDATE, CURRENT_DATE) | "date" (DATE '…') | "timestamp" { text } (TIMESTAMP '…')
//   "number" { text } | "string" { value, national } | "name" (colonne, qualifiée ou non)
//   "concat" { operands } | "arithmetic" { operands, operators } | "sign" { sign, operand }
//   "case" { results } | "cast" { operand, type: [start, end[ } | "subquery"
//   "call" { name, args, windowed }
//   "modified" { word, operand }   argument précédé de DISTINCT / ALL ou suivi de IGNORE / RESPECT NULLS
//   "unknown"                      forme que la Lecture ne connaît pas : jamais une erreur
// Une portion d'un même texte n'est lue qu'une fois : sans cela, chaque CASE relirait tous ceux qu'il contient.
const READ = new WeakMap();   // text → Map("start,end" → nœud)
export function readExpression(text, start, end) {
  if (!READ.has(text)) READ.set(text, new Map());
  const known = READ.get(text), key = `${start},${end}`;
  if (!known.has(key)) known.set(key, readNode(text, start, end));
  return known.get(key);
}

function readNode(text, start, end) {
  const node = (kind, more = {}) => ({ kind, start, end, parentheses, ...more });
  const read = (a, b) => readExpression(text, a, b);
  const readAll = (ranges) => ranges.map(([a, b]) => read(a, b));

  let parentheses = 0;
  while (text.isOp(start, "(") && text.matchParen(start, end) === end - 1) {
    start++; end--;
    parentheses++;
  }
  if (start >= end) return node("unknown");
  if (text.isWord(start, "SELECT", "WITH")) return node("subquery");   // avant ses propres opérateurs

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
  if (end - start === 2 && text.isWord(start, "TIMESTAMP") && text.t[start + 1].kind === "str") return node("timestamp", { text: text.t[start + 1].text });
  if (end - start === 3 && text.isOp(start + 1, ".")) return node("name");
  if (text.isWord(start, "CASE")) {
    const parts = readCase(text, start);
    return parts?.close === end - 1 ? node("case", { results: readAll(parts.results) }) : node("unknown");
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

// CASE écrit en k : portions de l'expression comparée (CASE d WHEN …), des WHEN et des valeurs rendues
// (THEN, ELSE), position de son END ; null s'il n'est pas écrit CASE … WHEN … THEN … [ELSE …] END.
export function readCase(text, k) {
  const marks = [];
  let close = null;
  for (let m = k + 1, depth = 0; m < text.t.length; m++) {
    if (text.isOp(m, ")") || text.isWord(m, "END")) {
      if (depth === 0) { close = m; break; }
      depth--;
    } else if (text.isOp(m, "(") || text.isWord(m, "CASE")) depth++;
    else if (depth === 0 && text.isWord(m, "WHEN", "THEN", "ELSE")) marks.push(m);
  }
  const words = marks.map((m) => text.t[m].upper);
  if (close === null || !text.isWord(close, "END") || !/^(WHEN THEN ?)+(ELSE)?$/.test(words.join(" "))) return null;
  const spans = (...kept) => marks.map((m, i) => [m + 1, marks[i + 1] ?? close]).filter((_, i) => kept.includes(words[i]));
  return { compared: [k + 1, marks[0]], whens: spans("WHEN"), results: spans("THEN", "ELSE"), close };
}

function stringValue(literal) {
  const national = /^[Nn]/.test(literal);
  return { national, value: literal.slice(national ? 2 : 1, -1).replace(/''/g, "'") };
}
