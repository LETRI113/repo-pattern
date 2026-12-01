import path from "node:path";

// Only prose can activate an import. Skip fenced blocks, indented examples,
// inline code and HTML comments before resolving a path from its containing file.
export function hasAgentsImport(markdown: string, root: string): boolean {
  const text = markdown.replace(/^ {0,3}(?:> ?)+/gm, "");
  const hidden = /^ {0,3}(`{3,}|~{3,})[^\r\n]*|<!--|`+|^(?: {4}|\t)[^\r\n]*/gm;
  const visible: string[] = [];
  let start = 0;
  for (let token = hidden.exec(text); token; token = hidden.exec(text)) {
    visible.push(text.slice(start, token.index));
    const fence = token[1];
    if (fence) {
      const closing = new RegExp("^ {0,3}" + fence[0] + "{" + fence.length + ",}[ \\t]*\\r?$", "gm");
      closing.lastIndex = hidden.lastIndex;
      hidden.lastIndex = closing.exec(text) ? closing.lastIndex : text.length;
    } else if (token[0] === "<!--") {
      const close = text.indexOf("-->", hidden.lastIndex);
      hidden.lastIndex = close < 0 ? text.length : close + 3;
    } else if (token[0].startsWith("`")) {
      const closing = new RegExp("(?<!`)" + token[0] + "(?!`)|\\n[ \\t]*\\r?\\n", "g");
      closing.lastIndex = hidden.lastIndex;
      if (closing.exec(text)?.[0] === token[0]) hidden.lastIndex = closing.lastIndex;
    }
    start = hidden.lastIndex;
  }
  visible.push(text.slice(start));
  const target = path.join(root, "AGENTS.md");
  const imports = /(?:^|\s)@((?:\\ |[^\s"'`<>\0])+)/gu;
  for (const match of visible.join("\0").matchAll(imports)) {
    if (path.resolve(root, match[1]!.replaceAll("\\ ", " ")) === target) return true;
  }
  return false;
}
