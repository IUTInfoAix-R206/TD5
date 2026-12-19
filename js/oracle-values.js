// oracle-values.js - valeurs d'Oracle : nombres décimaux, conversions implicites en nombre, NULL.
//
// Premier des modules de valeurs : oracle-values ← oracle-calendar ← oracle-formats ← oracle-text.
// Chacun n'importe que les précédents et ne connaît ni jeton ni requête
// (gardé par scripts/test-module-layers.mjs) ; oracle-install.js pose leurs fonctions sur une base.
//
// Une fonction ora… est le corps de la fonction SQL ORA_… que produit la traduction. Les
// erreurs sont levées sous forme de chaîne : sql.js la transmet telle quelle comme message
// d'erreur SQL (« ORA-01476: divisor is equal to zero »).

export const NUM_RE = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

export const idiv = (a, b) => Math.floor(a / b);
export const mod = (a, b) => a - idiv(a, b) * b;
export const pad0 = (v, w) => String(v).padStart(w, "0");

export function num(v) {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const s = v.trim();
    if (NUM_RE.test(s)) return Number(s);
  }
  throw "ORA-01722: invalid number";
}

// Développement décimal sans exposant du plus court affichage du nombre : [signe, ent, frac].
export function plain(x) {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(x));
  const sign = m[1], ip0 = m[2], fp0 = m[3] || "", exp = Number(m[4] || 0);
  let digits = ip0 + fp0, point = ip0.length + exp;
  if (point <= 0) {
    digits = "0".repeat(1 - point) + digits; point = 1;
  } else if (point > digits.length) {
    digits += "0".repeat(point - digits.length);
  }
  return [sign, digits.slice(0, point).replace(/^0+/, "") || "0", digits.slice(point).replace(/0+$/, "")];
}

// Conversion implicite nombre → texte façon Oracle (0.5 → '.5').
export function numText(x) {
  const [sign, ip, fp] = plain(x);
  if (!fp) return (sign && ip !== "0" ? "-" : "") + ip;
  return sign + (ip === "0" ? "" : ip) + "." + fp;
}

export const intArg = (v) => Math.trunc(num(v));

// Calcul décimal : un NUMBER d'Oracle est décimal (0.1 + 0.2 = 0.3), un réel de SQLite et de
// JavaScript est binaire (0.30000000000000004).
// decimals : nombre de décimales de l'écriture la plus courte.
export function decimals(x) {
  if (Number.isInteger(x)) return 0;
  const [mantissa, exponent] = String(x).split("e");
  return Math.max(0, (mantissa.split(".")[1]?.length ?? 0) - Number(exponent ?? 0));
}
// Résultat flottant dont on ne connaît pas les décimales : arrondi à 15 chiffres si les derniers
// sont alors des zéros (21.189999999999998 → 21.19) ; 1/3 ou la racine de 2 sont gardés. Trois
// zéros au moins : avec un seul, un quotient ou une racine sur dix perdrait ses derniers chiffres.
export function snap(x) {
  if (!(Math.abs(x) < 1e15) || Number.isInteger(x)) return x;
  const short = x.toPrecision(15);
  const digits = short.split("e")[0].replace(/[-.]/g, "").replace(/^0+/, "").replace(/0+$/, "");
  return digits.length <= 12 ? Number(short) : x;
}
// Résultat flottant qui a au plus places décimales : le réel le plus proche de la valeur décimale.
// Au-delà de 15 décimales, un opérande est lui-même un arrondi (SQRT(2) * SQRT(2)) : snap.
export function decimal(x, places) {
  if (Number.isInteger(x) || !Number.isFinite(x)) return x;
  const exact = places <= 100 ? Number(x.toFixed(places)) : x;
  return places > 15 ? snap(exact) : exact;
}
// Nombre rendu à SQLite en texte, pour numeric. À partir de 1e17, écriture à exposant : il reste un
// réel (une somme d'entiers de SQLite déborde à 9.2e18). NUMBER s'arrête avant 1e126.
export function numeral(x) {
  if (Math.abs(x) >= 1e126) throw "ORA-01426: numeric overflow";
  return Math.abs(x) >= 1e17 ? x.toExponential() : String(x);
}
export const addDecimal = (a, b) => decimal(a + b, Math.max(decimals(a), decimals(b)));
export function oraSnap(x) {
  return typeof x === "number" ? numeral(snap(x)) : x;
}

// Oracle : la chaîne vide est NULL.
export const nonEmpty = (s) => (s === "" ? null : s);

export const oraNvl = (a, b) => (a === null ? b : a);
export const oraNvl2 = (a, b, c) => (a === null ? c : b);

export function oraMod(a, b) {
  if (a === null || b === null) return null;
  const m = num(a), n = num(b);
  if (n === 0) return m;
  const scale = 10 ** Math.max(decimals(m), decimals(n));
  const x = Math.round(m * scale), y = Math.round(n * scale);
  return scale > 1 && Number.isSafeInteger(x) && Number.isSafeInteger(y) ? (x % y) / scale + 0 : m % n + 0;   // + 0 : pas de -0
}

// Fonctions mathématiques d'Oracle, à la place de celles de SQLite, qui rendent NULL hors de leur
// domaine (POWER(-8, 0.5), SQRT(-1), LN(0)) ou au-delà de 1e126 : Oracle les refuse. NULL rend NULL.
function within(x, inside, rule) {
  if (!inside) throw `ORA-01428: Argument ${numText(x)} is out of range. - ${rule}`;
}
// Résultat calculé en flottant : 2.9999999999999996 → 3 (snap).
function computed(x) {
  if (Math.abs(x) >= 1e126) throw "ORA-01426: numeric overflow";
  return Math.abs(x) < 1e-130 ? 0 : snap(x);
}
const onNumbers = (compute) => (...args) => (args.includes(null) ? null : computed(compute(...args.map(num))));
const power = onNumbers((x, y) => {
  within(x, x >= 0 || Number.isInteger(y), "un nombre négatif n'a pas de puissance d'exposant non entier (sa racine carrée n'existe pas).");
  return x ** y;
});
const root = onNumbers((x) => {
  within(x, x >= 0, "un nombre négatif n'a pas de racine carrée.");
  return Math.sqrt(x);
});
const positive = (x) => within(x, x > 0, "un logarithme ne se calcule que sur un nombre strictement positif.");
const naturalLog = onNumbers((x) => {
  positive(x);
  return Math.log(x);
});
const logarithm = onNumbers((base, x) => {
  positive(base);
  within(base, base !== 1, "la base d'un logarithme ne peut pas être 1.");
  positive(x);
  return base === 10 ? Math.log10(x) : base === 2 ? Math.log2(x) : Math.log(x) / Math.log(base);
});
const arc = (compute) => onNumbers((x) => {
  within(x, Math.abs(x) <= 1, "un sinus ou un cosinus est entre -1 et 1.");
  return compute(x);
});
const [exponential, arcSine, arcCosine, hyperbolicSine, hyperbolicCosine] =
  [onNumbers(Math.exp), arc(Math.asin), arc(Math.acos), onNumbers(Math.sinh), onNumbers(Math.cosh)];
// Nom SQL → fonction (sql.js en lit le nombre de paramètres).
export const MATH_FUNCTIONS = {
  power: (x, y) => power(x, y), log: (base, x) => logarithm(base, x), sqrt: (x) => root(x), ln: (x) => naturalLog(x),
  exp: (x) => exponential(x), asin: (x) => arcSine(x), acos: (x) => arcCosine(x),
  sinh: (x) => hyperbolicSine(x), cosh: (x) => hyperbolicCosine(x),
};

export const oraToNumber = (v) => (v === null ? null : num(v));

// Arrondi décimal exact (demi vers l'infini) à n décimales sur les chiffres : [ent, frac].
export function roundDigits(ip, fp, n) {
  const padded = fp + "0".repeat(n + 1);
  const keep = (ip + padded.slice(0, n)).split("");
  let carry = padded[n] >= "5", i = keep.length - 1;
  while (carry && i >= 0) {
    if (keep[i] === "9") {
      keep[i] = "0"; i--;
    } else {
      keep[i] = String.fromCharCode(keep[i].charCodeAt(0) + 1); carry = false;
    }
  }
  const s = (carry ? "1" : "") + keep.join("");
  const newIp = n ? s.slice(0, s.length - n) : s, newFp = n ? s.slice(s.length - n) : "";
  return [newIp.replace(/^0+/, "") || "0", newFp];
}

// Argument facultatif que l'étudiant a écrit et qui vaut NULL : la fonction rend NULL. (Omis, il
// arrive en NULL et prend sa valeur par défaut.) Voir given de Compat.
export const NULL_GIVEN = "\x01NULL";
export function oraGiven(v) {
  return v === null ? NULL_GIVEN : v;
}
export const isGivenNull = (v) => v === NULL_GIVEN || v === "";

// Valeur rangée dans une colonne de texte (INSERT … VALUES, INSERT … SELECT, UPDATE … SET) : un
// nombre y est écrit comme Oracle le convertit (.5, -.5, 100), pas comme SQLite (0.5, 100.0).
export function oraNumIn(v) {
  return typeof v === "number" ? numText(v) : v;
}
