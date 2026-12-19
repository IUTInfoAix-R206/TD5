// result-types.js - type qu'Oracle 23ai donne à une expression (colonne d'un CREATE TABLE … AS ou d'une
// vue), relevé sous Oracle (test-session-types-calcules.mjs). null : type non simulé.
// Un type : { type, size, precision, scale, chars?, notNull?, empty? }.
// NULL seul n'a pas de type : un VARCHAR2 de taille 0 (UNTYPED), que les autres valeurs remplacent. NULL + 1 en a
// un : NUMBER, empty. Une table ne peut pas avoir de colonne de taille 0 ou empty (ORA-01723) ; une vue, si.
import { dateFormatSize, numberFormatSize } from "./text-sizes.js";

const sqlType = (type, more = {}) => ({ type, size: null, precision: null, scale: null, ...more });
const NUMBER = sqlType("NUMBER");
const DATE = sqlType("DATE");
const TIMESTAMP_LITERAL = sqlType("TIMESTAMP", { scale: 9 });
const UNTYPED = sqlType("VARCHAR2", { size: 0 });
const empty = (type) => type && { ...type, empty: true };
const isUntyped = (t) => t?.type === "VARCHAR2" && t.size === 0;
const MAX_TEXT = 4000;      // octets d'un VARCHAR2 calculé
const BYTES_PER_CHAR = 4;   // AL32UTF8
const NUMBER_AS_TEXT = 40, DATE_AS_TEXT = 18;
const varchar = (size) => (size === null ? null : sqlType("VARCHAR2", { size: Math.min(size, MAX_TEXT) }));
const bytes = (text) => new TextEncoder().encode(text).length;
export const copyOf = (t) => t && sqlType(t.type, { size: t.size ?? null, precision: t.precision ?? null, scale: t.scale ?? null, ...(t.chars ? { chars: true } : {}) });

const isDate = (t) => t?.type === "DATE";
const isChar = (t) => t?.type === "CHAR";

// outils : column(node) → type d'une colonne ou undefined ; constant(node) → valeur en texte, null pour
// NULL, undefined si l'expression n'est pas constante ; subquery(node), cast(node) ; family(type).
export function resultTypes({ column, constant, subquery, cast, family }) {
  const isNumber = (t) => t && family(t) === "number";
  const isText = (t) => t && family(t) === "text" && t.size !== null && !t.chars && ["CHAR", "VARCHAR2"].includes(t.type);
  const isNull = (node) => node.kind === "null" || constant(node) === null;
  const isEmpty = (node) => isUntyped(typeOf(node)) || typeOf(node)?.empty === true;
  // Toujours NULL pour Oracle : une constante, une colonne de vue qui l'est, un calcul fait des deux.
  // CASE WHEN … THEN NULL END + 1 ne l'est pas.
  const alwaysNull = (node) => constant(node) === null || (node.kind === "name" && isEmpty(node)) ||
    (node.kind === "arithmetic" && node.operands.some(alwaysNull) &&
      node.operands.every((n) => alwaysNull(n) || constant(n) !== undefined));
  const typed = (nodes) => nodes.filter((n) => !isUntyped(typeOf(n)));

  // Type d'un nœud, lu une seule fois (sinon le coût double à chaque NVL imbriqué).
  const known = new Map();
  function typeOf(node) {
    if (!known.has(node)) known.set(node, column(node) ?? (BY_KIND[node.kind]?.(node) ?? null));
    return known.get(node);
  }

  const BY_KIND = {
    null: () => UNTYPED,
    number: () => NUMBER,
    clock: () => DATE,
    date: () => DATE,
    timestamp: ({ text }) => (/\.\d*[1-9]/.test(text) ? null : TIMESTAMP_LITERAL),   // fraction de seconde : non simulée
    string: ({ value, national }) => (national ? sqlType("NCHAR", { size: [...value].length }) : sqlType("CHAR", { size: bytes(value) })),
    sign: (node) => {
      if (node.sign === "+") return typeOf(node.operand);
      return isEmpty(node.operand) ? empty(NUMBER) : calculation([typeOf(node.operand)]);
    },
    concat: ({ operands }) => concatenation(operands),
    arithmetic,
    case: ({ results }) => commonType(results, { keepsChar: true }),
    cast,
    subquery: (node) => {
      const type = subquery(node);
      return type?.empty ? type : copyOf(type);
    },
    call,
  };

  // Taille d'une expression lue comme un texte ; null si elle est inconnue.
  function textSize(node) {
    const value = constant(node);
    if (value === null) return 0;
    if (value !== undefined) return /^-?\d*\.\d{14,}$/.test(value) ? NUMBER_AS_TEXT : bytes(value);   // 1/3 : 40
    const type = typeOf(node);
    if (isText(type)) return type.size;
    return isNumber(type) ? NUMBER_AS_TEXT : isDate(type) ? DATE_AS_TEXT : null;
  }
  const asText = (node) => varchar(textSize(node));

  // ── Règles communes à plusieurs expressions ──────────────────────────────

  const binaryType = (types) => types.find((t) => t.type === "BINARY_DOUBLE") ?? types.find((t) => t.type === "BINARY_FLOAT");

  // Calcul sur des nombres ; un texte y est converti.
  function calculation(types, { double = false } = {}) {
    if (types.some((t) => !t || !["number", "text"].includes(family(t)))) return null;
    const binary = binaryType(types);
    return !binary ? NUMBER : double ? sqlType("BINARY_DOUBLE") : copyOf(binary);
  }

  function arithmetic(node) {
    const { operands, operators } = node;
    const types = operands.map((n) => (isUntyped(typeOf(n)) ? NUMBER : typeOf(n)));
    if (types.some((t) => !t)) return null;
    const families = types.map(family);
    if (!families.includes("date")) return alwaysNull(node) ? empty(NUMBER) : calculation(types);
    if (operands.length !== 2) return null;
    switch (`${families[0]} ${operators[0]} ${families[1]}`) {
      case "date + number": case "date - number": case "date + text": case "date - text": case "number + date":
        return alwaysNull(node) ? empty(DATE) : DATE;
      case "date - date": return types.every(isDate) ? NUMBER : null;   // avec un TIMESTAMP : un intervalle
      default: return null;
    }
  }

  // a || b : CHAR si tout est CHAR ; NULL n'ajoute rien, mais rend le résultat VARCHAR2.
  function concatenation(operands, limit = Infinity) {
    const kept = typed(operands).filter((n) => !(typeOf(n)?.empty && isNull(n))), hasNull = kept.length < operands.length;
    if (!kept.length) return UNTYPED;
    const types = kept.map(typeOf);
    const national = (t) => t?.type === "NCHAR";
    if (!hasNull && types.some(national) && types.every((t) => national(t) || (isText(t) && isChar(t)))) {
      return sqlType("NCHAR", { size: Math.min(sum(types.map((t) => t.size)), limit) });
    }
    const sizes = kept.map((n, i) => (isText(types[i]) ? types[i].size : textSize(n)));
    if (sizes.includes(null)) return null;
    return sqlType(!hasNull && types.every(isChar) ? "CHAR" : "VARCHAR2", { size: Math.min(sum(sizes), limit) });
  }

  // NVL, GREATEST, LAG… : la famille de la première valeur qui n'est pas NULL.
  function firstFamily(nodes) {
    const kept = typed(nodes);
    if (!kept.length) return UNTYPED;
    if (nodes.every(isEmpty)) return empty(typeOf(kept[0]));
    const first = typeOf(kept[0]);
    if (isDate(first)) return DATE;
    if (isNumber(first)) return calculation([first, ...kept.slice(1).map(typeOf).filter(isNumber)]);
    return isText(first) ? largest(kept.map(textSize)) : null;
  }

  // CASE, DECODE : le type commun des résultats ; keepsChar : des CHAR de même taille restent CHAR.
  // Après un premier résultat typé, un calcul qui vaut NULL (ELSE NULL + 1) prend son type.
  function commonType(results, { keepsChar }) {
    const all = typed(results).map(typeOf);
    if (!all.length) return UNTYPED;
    if (all.some((t) => !t)) return null;
    if (all.every((t) => t.empty)) return all[0];
    const types = all.filter((t, i) => i === 0 || !t.empty);
    // NULL seul laisse à un nombre sa précision ; NULL + 1 ou NULL || NULL, non.
    const loose = results.some((n) => isEmpty(n) && (n.kind !== "null" || n.parentheses));
    if (types.every(isNumber)) {
      if (!loose && types.every((t) => sameType(t, types[0]))) return copyOf(types[0]);
      return copyOf(binaryType(types)) ?? (types.every((t) => t.type === "NUMBER") ? NUMBER : null);
    }
    if (types.every(isDate)) return DATE;
    if (!types.every(isText)) return null;
    const size = Math.max(...types.map((t) => t.size));
    return sqlType(keepsChar && types.every((t) => isChar(t) && t.size === size) ? "CHAR" : "VARCHAR2", { size });
  }

  // ── Fonctions : CALLS[nom] = { arity, type(args, node) } ─────────────────

  function call(node) {
    const rule = CALLS[node.name];
    if (!rule || (rule.windowed && !node.windowed)) return null;
    const [min, max = min] = rule.arity;
    return node.args.length >= min && node.args.length <= max ? rule.type(node.args, node) : null;
  }

  const ANY = [0, Infinity], SOME = [1, Infinity];
  const rules = (names, arity, type, more = {}) => Object.fromEntries(names.map((n) => [n, { arity, type, ...more }]));
  const unmodified = (node) => (node.kind === "modified" && node.word !== "NULLS" ? node.operand : node);
  // Fonction calculée à la compilation quand tout est constant : la longueur de son résultat.
  const folded = (type) => (args, node) => (constant(node) !== undefined ? asText(node) : type(args, node));
  const integer = (node) => {
    const value = constant(node);
    return value === undefined || value === null || !Number.isFinite(Number(value)) ? null : Math.trunc(Number(value));
  };

  function numberOf(args, { name }, double) {
    const values = args.map(unmodified);
    if (values.some(isNull)) {
      if (name === "SUM" || name === "AVG") return NUMBER;
      if (values.every((n) => constant(n) !== undefined)) return empty(NUMBER);
    }
    return calculation(values.map((n) => (isUntyped(typeOf(n)) ? NUMBER : typeOf(n))), { double });
  }
  const sameNumber = (args, node) => numberOf(args, node, false);
  const doubleNumber = (args, node) => numberOf(args, node, true);

  function rounded(args) {
    if (isNull(args[0])) return empty(NUMBER);
    const type = typeOf(args[0]);
    if (isDate(type)) return DATE;
    const number = calculation([type]);
    return args.length === 1 ? number : number && NUMBER;   // avec des décimales : NUMBER
  }
  function sameValue(node) {   // NULLIF, FIRST_VALUE : le type de la valeur, sans précision pour un nombre
    const type = typeOf(node.kind === "modified" && node.word === "NULLS" ? node.operand : node);
    if (type?.empty) return type;
    return isNumber(type) ? calculation([type]) : copyOf(type);
  }
  function extreme([arg]) {    // MAX, MIN
    const node = arg.kind === "modified" && arg.word === "DISTINCT" ? arg.operand : arg;
    const type = typeOf(node);
    if (type?.empty) return type;
    return type && ["NUMBER", "FLOAT"].includes(type.type) ? NUMBER : copyOf(type);
  }
  function otherCase([arg]) {  // UPPER, LOWER
    const type = typeOf(arg);
    return type && family(type) === "text" ? copyOf(type) : asText(arg);
  }
  function coalesce(args, node) {
    const types = typed(args).map(typeOf);
    if (types.length && types.every((t) => isText(t) && isChar(t) && t.size === types[0].size)) return copyOf(types[0]);
    return typeof constant(node) === "string" && isText(types[0]) ? asText(node) : firstFamily(args);
  }
  function nvl(args, node) {
    const type = firstFamily(args);
    return type?.type === "VARCHAR2" && !isUntyped(type) && constant(node) !== undefined ? asText(node) : type;
  }
  function substring([text, start, length]) {
    const size = textSize(text), from = integer(start);
    if (size === null) return null;
    const left = !from ? size : from > 0 ? size - from + 1 : -from > size ? 0 : -from;
    return varchar(BYTES_PER_CHAR * Math.max(0, Math.min(left, (length && integer(length)) ?? Infinity)));
  }
  function padded([text, width]) {
    const chars = integer(width);
    return textSize(text) === null ? null : varchar(chars === null ? MAX_TEXT : BYTES_PER_CHAR * Math.max(0, chars));
  }
  function replaced([text, , by]) {   // chaque octet du texte peut devenir le remplacement
    const size = textSize(text), bySize = by ? textSize(by) : 0;
    return size === null || bySize === null ? null : varchar(size * Math.max(bySize, 1));
  }
  function toChar(args, node) {
    const [value, format] = args;
    const type = value.kind === "null" ? null : typeOf(value);
    const formatsNumber = format && (isNull(value) || !isDate(type));
    if (!formatsNumber && (format || !isText(type)) && constant(node) !== undefined) return asText(node);
    if (!format) return isText(type) ? copyOf(type) : asText(value);
    if (value.kind !== "null" && (!type || !(isDate(type) || ["number", "text"].includes(family(type))))) return null;
    const pattern = constant(format);
    if (pattern === undefined) return varchar(isDate(type) ? 75 : MAX_TEXT);
    if (pattern === null) return varchar(isDate(type) ? DATE_AS_TEXT : 1);
    return varchar(isDate(type) ? dateFormatSize(pattern) : numberFormatSize(pattern));
  }
  // DECODE, LAG, GREATEST : une première valeur NULL sans type vaut un texte, et les suivantes y sont converties.
  const asFirst = (results, type) => (isUntyped(typeOf(results[0])) ? largest(results.map(textSize)) : type());
  function extremeOf(args) {   // GREATEST, LEAST : NULL si une valeur l'est
    if (!args.some(isNull) || args.some((n) => constant(n) === undefined)) return asFirst(args, () => firstFamily(args));
    return isUntyped(typeOf(args[0])) ? UNTYPED : empty(firstFamily(args));
  }
  function decode(args) {
    const results = args.slice(1).filter((_, i, rest) => i % 2 === 1 || i === rest.length - 1);
    return asFirst(results, () => commonType(results, { keepsChar: false }) ?? firstFamily(results));
  }

  const CALLS = {
    ...rules(["TO_DATE", "ADD_MONTHS", "LAST_DAY", "NEXT_DAY"], ANY, () => DATE),
    ...rules(["MONTHS_BETWEEN", "EXTRACT", "COUNT", "GROUPING", "GROUPING_ID",
      "ROW_NUMBER", "RANK", "DENSE_RANK", "NTILE", "PERCENT_RANK", "CUME_DIST"], ANY, () => NUMBER),
    ...rules(["LENGTH", "INSTR", "SIGN", "TO_NUMBER"], ANY, ([arg]) => (arg && isNull(arg) ? empty(NUMBER) : NUMBER)),
    ...rules(["ABS", "CEIL", "FLOOR", "SQRT", "MOD", "SUM", "AVG", "RATIO_TO_REPORT"], SOME, sameNumber),
    ...rules(["POWER", "EXP", "LN", "LOG", "SIN", "COS", "TAN"], SOME, doubleNumber),
    ...rules(["ROUND", "TRUNC"], SOME, rounded),
    ...rules(["MAX", "MIN"], [1], extreme),
    ...rules(["MEDIAN"], [1], ([arg]) => (isDate(typeOf(arg)) ? DATE : calculation([typeOf(arg)]))),
    ...rules(["NVL"], [2], nvl),
    ...rules(["NVL2"], [3], ([, ...values]) => firstFamily(values)),
    ...rules(["COALESCE"], [2, Infinity], coalesce),
    ...rules(["NULLIF"], [2], ([value]) => (value.kind === "null" ? null : sameValue(value))),
    ...rules(["GREATEST", "LEAST"], SOME, extremeOf),
    ...rules(["DECODE"], [3, Infinity], decode),
    ...rules(["LAG", "LEAD"], SOME, ([value, , ...fallback]) => asFirst([value, ...fallback], () => firstFamily([value, ...fallback])), { windowed: true }),
    ...rules(["FIRST_VALUE", "LAST_VALUE", "NTH_VALUE"], SOME, ([value]) => sameValue(value), { windowed: true }),
    ...rules(["UPPER", "LOWER"], [1], otherCase),
    ...rules(["INITCAP", "TRIM"], [1], folded(([text]) => asText(text))),
    ...rules(["LTRIM", "RTRIM"], [1, 2], folded(([text]) => asText(text))),
    ...rules(["SUBSTR"], [2, 3], folded(substring)),
    ...rules(["LPAD", "RPAD"], [2, 3], folded(padded)),
    ...rules(["REPLACE"], [2, 3], folded(replaced)),
    ...rules(["CONCAT"], [2], (args) => concatenation(args, MAX_TEXT)),
    ...rules(["TO_CHAR"], SOME, toChar),
  };

  return typeOf;
}

const sum = (numbers) => numbers.reduce((a, b) => a + b, 0);
const largest = (sizes) => (sizes.includes(null) ? null : varchar(Math.max(...sizes)));
const sameType = (a, b) => a.type === b.type && (a.precision ?? null) === (b.precision ?? null) && (a.scale ?? null) === (b.scale ?? null);
