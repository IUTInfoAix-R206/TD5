// result-types.js - type qu'Oracle 23ai donne à une expression (colonne d'un CREATE TABLE … AS ou d'une
// vue), relevé sous Oracle (test-session-types-calcules.mjs). null : type non simulé.
// Un type : { type, size, precision, scale, chars?, notNull? }.
import { dateFormatSize, numberFormatSize } from "./text-sizes.js";

const sqlType = (type, more = {}) => ({ type, size: null, precision: null, scale: null, ...more });
const NUMBER = sqlType("NUMBER");
const DATE = sqlType("DATE");
const MAX_TEXT = 4000;      // octets d'un VARCHAR2 calculé
const BYTES_PER_CHAR = 4;   // AL32UTF8
const NUMBER_AS_TEXT = 40, DATE_AS_TEXT = 18;
const varchar = (size) => (size === null ? null : sqlType("VARCHAR2", { size: Math.min(size, MAX_TEXT) }));
const bytes = (text) => new TextEncoder().encode(text).length;
export const copyOf = (t) => t && sqlType(t.type, { size: t.size ?? null, precision: t.precision ?? null, scale: t.scale ?? null, ...(t.chars ? { chars: true } : {}) });

const isDate = (t) => t?.type === "DATE";
const isChar = (t) => t?.type === "CHAR";

// outils : column(node) → type d'une colonne ou undefined ; constant(node) → valeur en texte, null pour
// NULL, undefined si l'expression n'est pas constante ; subquery(node), cast(node) ; family(type) ;
// emptyColumn() lève ORA-01723.
export function resultTypes({ column, constant, subquery, cast, family, emptyColumn }) {
  const isNumber = (t) => t && family(t) === "number";
  const isText = (t) => t && family(t) === "text" && t.size !== null && !t.chars && ["CHAR", "VARCHAR2"].includes(t.type);
  const isNull = (node) => node.kind === "null" || constant(node) === null;
  const withoutNulls = (nodes) => nodes.filter((n) => n.kind !== "null");

  // Type d'un nœud, lu une seule fois (sinon le coût double à chaque NVL imbriqué).
  const known = new Map();
  function typeOf(node) {
    if (!known.has(node)) known.set(node, column(node) ?? (BY_KIND[node.kind]?.(node) ?? null));
    return known.get(node);
  }

  const BY_KIND = {
    null: () => emptyColumn(),
    number: () => NUMBER,
    clock: () => DATE,
    date: () => DATE,
    string: ({ value, national }) => (national ? sqlType("NCHAR", { size: [...value].length }) : sqlType("CHAR", { size: bytes(value) })),
    sign: ({ sign, operand }) => (sign === "-" ? calculation([typeOf(operand)]) : typeOf(operand)),
    concat: ({ operands }) => concatenation(operands),
    arithmetic,
    case: ({ results }) => commonType(results, { keepsChar: true }),
    cast,
    subquery: (node) => copyOf(subquery(node)),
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
    if (operands.every((n) => n.kind === "null") || constant(node) === null) return emptyColumn();
    const types = operands.map((n) => (n.kind === "null" ? NUMBER : typeOf(n)));
    if (types.some((t) => !t)) return null;
    const families = types.map(family);
    if (!families.includes("date")) return calculation(types);
    if (operands.length !== 2) return null;
    switch (`${families[0]} ${operators[0]} ${families[1]}`) {
      case "date + number": case "date - number": case "date + text": case "date - text": case "number + date": return DATE;
      case "date - date": return NUMBER;
      default: return null;
    }
  }

  // a || b : CHAR si tout est CHAR ; NULL n'ajoute rien, mais rend le résultat VARCHAR2.
  function concatenation(operands, limit = Infinity) {
    const kept = withoutNulls(operands), hasNull = kept.length < operands.length;
    if (!kept.length) return emptyColumn();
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
    const kept = withoutNulls(nodes);
    if (!kept.length) return varchar(0);
    const first = typeOf(kept[0]);
    if (isDate(first)) return DATE;
    if (isNumber(first)) return calculation([first, ...kept.slice(1).map(typeOf).filter(isNumber)]);
    return isText(first) ? largest(kept.map(textSize)) : null;
  }

  // CASE, DECODE : le type commun des résultats ; keepsChar : des CHAR de même taille restent CHAR.
  // Une branche calculée qui vaut NULL (THEN NULL + 1) : type non simulé, sauf si elles le sont toutes.
  function commonType(results, { keepsChar }) {
    const kept = results.filter((n) => n.kind !== "null" || n.parenthesized);
    const empty = kept.filter(isNull);
    if (keepsChar && empty.length) return empty.length === results.length ? emptyColumn() : null;
    const types = kept.map(typeOf);
    if (!types.length || types.some((t) => !t)) return null;
    if (types.every(isNumber)) {
      if (types.every((t) => sameType(t, types[0]))) return copyOf(types[0]);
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
      if (values.every((n) => constant(n) !== undefined)) return emptyColumn();
    }
    return calculation(values.map((n) => (n.kind === "null" ? NUMBER : typeOf(n))), { double });
  }
  const sameNumber = (args, node) => numberOf(args, node, false);
  const doubleNumber = (args, node) => numberOf(args, node, true);

  function rounded(args) {
    if (isNull(args[0])) return emptyColumn();
    const type = typeOf(args[0]);
    if (isDate(type)) return DATE;
    const number = calculation([type]);
    return args.length === 1 ? number : number && NUMBER;   // avec des décimales : NUMBER
  }
  function sameValue(node) {   // NULLIF, FIRST_VALUE : le type de la valeur, sans précision pour un nombre
    const type = typeOf(node.kind === "modified" && node.word === "NULLS" ? node.operand : node);
    return isNumber(type) ? calculation([type]) : copyOf(type);
  }
  function extreme([arg]) {    // MAX, MIN
    const node = arg.kind === "modified" && arg.word === "DISTINCT" ? arg.operand : arg;
    if (node.kind === "null") return varchar(0);
    const type = typeOf(node);
    return type && ["NUMBER", "FLOAT"].includes(type.type) ? NUMBER : copyOf(type);
  }
  function otherCase([arg]) {  // UPPER, LOWER
    if (arg.kind === "null") return varchar(0);
    const type = typeOf(arg);
    return type && family(type) === "text" ? copyOf(type) : asText(arg);
  }
  function coalesce(args, node) {
    const types = withoutNulls(args).map(typeOf);
    if (types.length && types.every((t) => isText(t) && isChar(t) && t.size === types[0].size)) return copyOf(types[0]);
    return typeof constant(node) === "string" && isText(types[0]) ? asText(node) : firstFamily(args);
  }
  function nvl(args, node) {
    const type = firstFamily(args);
    return type?.type === "VARCHAR2" && constant(node) !== undefined ? asText(node) : type;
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
  function decode(args) {
    const results = args.slice(1).filter((_, i, rest) => i % 2 === 1 || i === rest.length - 1);
    return commonType(results, { keepsChar: false }) ?? firstFamily(results);
  }

  const CALLS = {
    ...rules(["TO_DATE", "ADD_MONTHS", "LAST_DAY", "NEXT_DAY"], ANY, () => DATE),
    ...rules(["MONTHS_BETWEEN", "EXTRACT", "COUNT", "GROUPING", "GROUPING_ID",
      "ROW_NUMBER", "RANK", "DENSE_RANK", "NTILE", "PERCENT_RANK", "CUME_DIST"], ANY, () => NUMBER),
    ...rules(["LENGTH", "INSTR", "SIGN", "TO_NUMBER"], ANY, ([arg]) => (arg && isNull(arg) ? emptyColumn() : NUMBER)),
    ...rules(["ABS", "CEIL", "FLOOR", "SQRT", "MOD", "SUM", "AVG", "RATIO_TO_REPORT"], SOME, sameNumber),
    ...rules(["POWER", "EXP", "LN", "LOG", "SIN", "COS", "TAN"], SOME, doubleNumber),
    ...rules(["ROUND", "TRUNC"], SOME, rounded),
    ...rules(["MAX", "MIN"], [1], extreme),
    ...rules(["MEDIAN"], [1], ([arg]) => (isDate(typeOf(arg)) ? DATE : calculation([typeOf(arg)]))),
    ...rules(["NVL"], [2], nvl),
    ...rules(["NVL2"], [3], ([, ...values]) => firstFamily(values)),
    ...rules(["COALESCE"], [2, Infinity], coalesce),
    ...rules(["NULLIF"], [2], ([value]) => (value.kind === "null" ? null : sameValue(value))),
    ...rules(["GREATEST", "LEAST"], SOME, firstFamily),
    ...rules(["DECODE"], [3, Infinity], decode),
    ...rules(["LAG", "LEAD"], SOME, ([value, , ...fallback]) => firstFamily([value, ...fallback]), { windowed: true }),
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
