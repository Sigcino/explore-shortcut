/** Minimal glob → RegExp: supports `**`, `*`, `?`. Patterns without `/` match the basename anywhere (gitignore-like). */
export function globToRegExp(glob: string): RegExp {
  const anchored = glob.includes("/");
  let g = glob.replace(/^\.\//, "").replace(/^\//, "");
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "*") {
      if (g[i + 1] === "*") {
        const slashAfter = g[i + 2] === "/";
        re += slashAfter ? "(?:.*/)?" : ".*";
        i += slashAfter ? 2 : 1;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(anchored ? `^${re}(?:/.*)?$` : `(?:^|/)${re}(?:/.*)?$`);
}

export function makeMatcher(globs: readonly string[]): (relPosix: string) => boolean {
  const res = globs.filter((g) => typeof g === "string" && g.length > 0).map(globToRegExp);
  return (p) => res.some((r) => r.test(p));
}
