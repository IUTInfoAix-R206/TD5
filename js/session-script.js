// session-script.js - découpage d'un script en instructions, comme SQL*Plus.

import { TOKEN_RE } from "./sql-tokens.js";

// Commandes SQL*Plus : elles se terminent à la fin de la ligne.
const COMMAND = "(?:PROMPT|REM|REMARK|EXIT|QUIT|DESC|DESCRIBE|SHOW|COLUMN|SPOOL|START)(?=[ \\t;\\r\\n]|$)[^\\n]*" +
  "|SET[ \\t]+(?!TRANSACTION\\b|CONSTRAINTS?\\b)[^\\n]*";
const COMMAND_AT = new RegExp(COMMAND, "iy");
export const COMMAND_START = new RegExp(`^(?:${COMMAND})`, "i");
const SLASH_AT = /\/[ \t\r]*(?:\n|$)/y;

function matchAt(re, text, pos) {
  re.lastIndex = pos;
  return re.exec(text);
}

// Découpe un script SQL*Plus en instructions (sans « ; » final ni « / »).
export function splitScript(text) {
  const out = [];
  let pos = 0;
  const n = text.length;
  const atLineStart = (at) => !text.slice(text.lastIndexOf("\n", at - 1) + 1, at).trim();
  while (pos < n) {
    let m = matchAt(TOKEN_RE, text, pos);
    if (m.groups.ws !== undefined || m.groups.comment !== undefined || m[0] === ";") {
      pos += m[0].length;
      continue;
    }
    if (atLineStart(pos)) {
      const slash = matchAt(SLASH_AT, text, pos);
      if (slash) {
        pos += slash[0].length;
        continue;
      }
    }
    const command = matchAt(COMMAND_AT, text, pos);
    if (command) {
      out.push(command[0].replace(/[\s;]+$/, ""));
      pos += command[0].length;
      continue;
    }
    const block = ["BEGIN", "DECLARE"].includes(m[0].toUpperCase());
    const start = pos;
    let end = pos;
    while (pos < n) {
      m = matchAt(TOKEN_RE, text, pos);
      if (m.groups.ws !== undefined || m.groups.comment !== undefined) {
        pos += m[0].length;
        continue;
      }
      if (!block && m[0] === ";") {
        pos += 1;
        break;
      }
      if (m[0] === "/") {
        const slash = matchAt(SLASH_AT, text, pos);
        if (slash && atLineStart(pos)) {
          pos += slash[0].length;
          break;
        }
      }
      pos += m[0].length;
      end = pos;
    }
    out.push(text.slice(start, end));
  }
  return out;
}
