type Operator = "contains" | "exact" | "regex";

function normalize(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

// Accept only single-character atoms. Bound fixed repeats and permit at
// most one nonterminal variable repeat. Its start must be anchored or
// preceded by a literal outside its alphabet, so failed searches cannot
// rescan overlapping runs. A final greedy repeat has no suffix to retry.
function compileRegex(pattern: string): RegExp {
  if (pattern.length > 256)
    throw Error("Fulltext regex exceeds 256 characters");
  const unsafe =
    "Unsupported fulltext regex: use simple atoms and bounded repeats";
  const token =
    /(?:\\[dDsSwWbnrtf\\.^$*+?()[\]{}|/-]|\[(?:\\.|[^\]\\])+\]|[^\[\]\\(){}|*+?])([*+?]|\{\d+\})?/uy;
  let previous = "",
    width = 0,
    variable = false;
  while (token.lastIndex < pattern.length) {
    const match = token.exec(pattern);
    if (!match) throw Error(unsafe);
    const quantifier = match[1] || "";
    const atom = match[0].slice(0, match[0].length - quantifier.length);
    width += quantifier.startsWith("{") ? Number(quantifier.slice(1, -1)) : 1;
    if (width > 256 || quantifier.startsWith("{0")) throw Error(unsafe);
    if (
      ["+", "*", "?"].includes(quantifier) &&
      token.lastIndex < pattern.length
    ) {
      if (variable) throw Error(unsafe);
      variable = true;
      if (quantifier !== "?" && previous !== "^") {
        if (
          !/^[a-z0-9 _:-]$/i.test(previous) ||
          new RegExp(atom, "iu").test(previous)
        )
          throw Error(unsafe);
      }
    }
    previous = atom;
  }
  const regex = new RegExp(pattern, "iu");
  if (regex.test("")) throw Error("Fulltext regex must not match empty text");
  return regex;
}

export function createFulltextMatcher(query: string, operator: Operator) {
  if (!["contains", "exact", "regex"].includes(operator))
    throw Error("Invalid fulltextOperator");
  const literal = normalize(query);
  if (!literal) throw Error("Empty fulltext query");
  let regex: RegExp;
  if (operator === "regex") {
    try {
      regex = compileRegex(query);
    } catch (e) {
      if (e instanceof SyntaxError) throw Error("Invalid fulltext regex");
      throw e;
    }
  } else {
    const escaped = literal.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&");
    regex = new RegExp(
      operator === "exact" ? "^" + escaped + "$" : escaped,
      "iu",
    );
  }
  // Zotero's native word index is prefix-based. A term in the middle of
  // a word is not a safe prefilter. Use only mandatory, left-bounded words.
  const prefix =
    operator === "regex"
      ? query.match(/^\^?[a-z0-9 -]+/i)?.[0].slice(0, -1) || ""
      : literal;
  const word =
    (operator === "exact" && prefix.match(/^[a-z0-9]+/i)?.[0]) ||
    prefix.match(/[ -]([a-z0-9]+)/i)?.[1];
  return {
    word,
    snippet(source: string) {
      const text = normalize(source);
      const match = regex.exec(text);
      if (!match || !text) return null;
      const from = Math.max(0, match.index - 50);
      const to = Math.min(
        text.length,
        match.index + Math.min(match[0].length, 150) + 50,
      );
      return (
        (from ? "..." : "") +
        text.slice(from, to) +
        (to < text.length ? "..." : "")
      );
    },
  };
}
