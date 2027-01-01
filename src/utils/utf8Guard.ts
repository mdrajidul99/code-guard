import { parse, type Node } from 'acorn';

const NON_ASCII_RE = /[^\x00-\x7F]/;

export const CG_U8_HELPER =
  "var _cgU8=function(s){var b=atob(s),a=new Uint8Array(b.length);for(var i=0;i<b.length;i++)a[i]=b.charCodeAt(i);return new TextDecoder('utf-8').decode(a);};";

interface TextReplacement {
  start: number;
  end: number;
  text: string;
}

interface AstNodeLike extends Node {
  [key: string]: unknown;
}

/**
 * Encodes any UTF-8 string (including Bengali letters, conjuncts, vowel signs, and emojis)
 * into pure ASCII Base64 using TextEncoder.
 */
export function utf8ToBase64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Decodes pure ASCII Base64 back into UTF-8 string using TextDecoder.
 */
export function base64ToUtf8(b64: string): string | null {
  try {
    const clean = b64.trim().replace(/\s+/g, '');
    if (!clean || !/^[A-Za-z0-9+/=]+$/.test(clean)) return null;
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

function parseJsAst(code: string): AstNodeLike | null {
  const preferModule = /^\s*(?:import|export)\b/m.test(code);
  const order: Array<'module' | 'script'> = preferModule
    ? ['module', 'script']
    : ['script', 'module'];

  for (const sourceType of order) {
    try {
      return parse(code, {
        ecmaVersion: 'latest',
        sourceType,
        allowReturnOutsideFunction: sourceType === 'script',
      }) as unknown as AstNodeLike;
    } catch {
      // Try next sourceType
    }
  }
  return null;
}

function isAstNode(value: unknown): value is AstNodeLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string' &&
    typeof (value as { start?: unknown }).start === 'number' &&
    typeof (value as { end?: unknown }).end === 'number'
  );
}

function shouldSkipStringLiteral(node: AstNodeLike, parent: AstNodeLike | null): boolean {
  if (!parent) return false;
  const pType = parent.type;

  // Do not break non-computed object keys / destructuring keys ({ "বাংলা": 1 })
  if (pType === 'Property' && parent.key === node && !parent.computed) {
    return true;
  }
  // Do not break class method/field literal keys
  if (
    (pType === 'MethodDefinition' || pType === 'PropertyDefinition') &&
    parent.key === node &&
    !parent.computed
  ) {
    return true;
  }
  // Do not break static import/export module specifiers
  if (
    (pType === 'ImportDeclaration' ||
      pType === 'ExportNamedDeclaration' ||
      pType === 'ExportAllDeclaration') &&
    parent.source === node
  ) {
    return true;
  }
  if (pType === 'ImportSpecifier' || pType === 'ExportSpecifier' || pType === 'ImportAttribute') {
    return true;
  }
  // Do not break directive prologues ('use strict')
  if (pType === 'ExpressionStatement' && typeof parent.directive === 'string') {
    return true;
  }

  return false;
}

/**
 * AST-based preprocessor run strictly BEFORE javascript-obfuscator.
 * Replaces every non-ASCII string Literal and TemplateLiteral static quasi
 * with `_cgU8("PURE_ASCII_UTF8_BASE64")` without breaking object keys,
 * regex literals, or `${...}` expressions, and prepends the ES5 `_cgU8`
 * decoder helper only if at least one non-ASCII string was protected.
 */
export function protectNonAsciiWithUtf8Helper(code: string): string {
  if (!code || !code.trim()) return code;

  // Quick check: raw non-ASCII chars OR \uXXXX / \u{...} / \xXX escapes in source
  const mightContainNonAscii = NON_ASCII_RE.test(code) || /\\u[0-9a-fA-F{]|\\x[89a-fA-F]/.test(code);
  if (!mightContainNonAscii) return code;

  const ast = parseJsAst(code);
  if (!ast) return code;

  const replacements: TextReplacement[] = [];

  const visit = (node: AstNodeLike, parent: AstNodeLike | null): void => {
    if (node.type === 'Literal') {
      // Skip RegExp literals and non-string literals
      if (node.regex || typeof node.value !== 'string') return;
      if (shouldSkipStringLiteral(node, parent)) return;
      if (NON_ASCII_RE.test(node.value)) {
        const b64 = utf8ToBase64(node.value);
        replacements.push({
          start: node.start,
          end: node.end,
          text: `_cgU8("${b64}")`,
        });
      }
      return;
    }

    if (node.type === 'TemplateLiteral') {
      const isTagged = parent?.type === 'TaggedTemplateExpression' && parent.quasi === node;
      const quasis = Array.isArray(node.quasis) ? (node.quasis as AstNodeLike[]) : [];
      const expressions = Array.isArray(node.expressions) ? (node.expressions as AstNodeLike[]) : [];

      if (!isTagged) {
        if (expressions.length === 0 && quasis.length === 1) {
          const valObj = quasis[0].value as { cooked?: string | null; raw?: string } | undefined;
          const strVal = valObj?.cooked ?? valObj?.raw ?? '';
          if (NON_ASCII_RE.test(strVal)) {
            const b64 = utf8ToBase64(strVal);
            replacements.push({
              start: node.start,
              end: node.end,
              text: `_cgU8("${b64}")`,
            });
            return;
          }
        } else {
          for (const quasi of quasis) {
            const valObj = quasi.value as { cooked?: string | null; raw?: string } | undefined;
            const strVal = valObj?.cooked ?? valObj?.raw ?? '';
            if (strVal && NON_ASCII_RE.test(strVal)) {
              const b64 = utf8ToBase64(strVal);
              replacements.push({
                start: quasi.start,
                end: quasi.end,
                text: `\${_cgU8("${b64}")}`,
              });
            }
          }
        }
      }

      // Always traverse inside ${...} expressions cleanly
      for (const expr of expressions) {
        if (isAstNode(expr)) {
          visit(expr, node);
        }
      }
      return;
    }

    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') {
        continue;
      }
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isAstNode(item)) {
            visit(item, node);
          }
        }
      } else if (isAstNode(child)) {
        visit(child, node);
      }
    }
  };

  visit(ast, null);

  if (replacements.length === 0) {
    return code;
  }

  // Apply replacements from end to start so offsets stay exact
  replacements.sort((a, b) => b.start - a.start);
  let out = code;
  for (const rep of replacements) {
    out = out.slice(0, rep.start) + rep.text + out.slice(rep.end);
  }

  // Check AST top-level statements (never string literals) for an existing _cgU8 declaration
  const body = Array.isArray(ast.body) ? (ast.body as AstNodeLike[]) : [];
  const hasTopLevelCgU8 = body.some((stmt) => {
    if (stmt.type === 'FunctionDeclaration') {
      const id = stmt.id as AstNodeLike | undefined;
      return id?.name === '_cgU8';
    }
    if (stmt.type === 'VariableDeclaration' && Array.isArray(stmt.declarations)) {
      return (stmt.declarations as AstNodeLike[]).some((d) => {
        const id = d.id as AstNodeLike | undefined;
        return id?.name === '_cgU8';
      });
    }
    return false;
  });

  if (hasTopLevelCgU8) {
    return out;
  }

  // Insert helper AFTER leading directive prologues ('use strict') and ESM ImportDeclarations.
  // Neither directives nor ImportDeclarations are modified by replacements, so their AST offsets stay exact.
  let helperInsertPos = 0;
  for (const stmt of body) {
    if (
      (stmt.type === 'ExpressionStatement' && typeof stmt.directive === 'string') ||
      stmt.type === 'ImportDeclaration'
    ) {
      helperInsertPos = stmt.end;
    } else {
      break;
    }
  }

  if (helperInsertPos > 0) {
    return `${out.slice(0, helperInsertPos)}\n${CG_U8_HELPER}\n${out.slice(helperInsertPos)}`;
  }

  return `${CG_U8_HELPER}\n${out}`;
}

/**
 * Restores `_cgU8("BASE64")` calls back into clean UTF-8 JavaScript string literals
 * and cleans up the `_cgU8` helper declaration when no calls remain.
 */
export function decodeUtf8HelperCalls(code: string): { result: string; count: number } {
  if (!code || !code.includes('_cgU8')) {
    return { result: code, count: 0 };
  }

  let count = 0;
  let result = code.replace(
    /\b_cgU8\s*\(\s*(['"])([A-Za-z0-9+/=\s]+)\1\s*\)/g,
    (match, _q, b64) => {
      const decoded = base64ToUtf8(b64);
      if (decoded !== null) {
        count++;
        return JSON.stringify(decoded);
      }
      return match;
    }
  );

  // Strip unused _cgU8 helper declaration cleanly
  if (count > 0 && !/\b_cgU8\s*\(/.test(result)) {
    result = result.replace(
      /(?:var|let|const)\s+_cgU8\s*=\s*function\s*\(\s*s\s*\)\s*\{[\s\S]{0,300}?TextDecoder\s*\(\s*['"]utf-8['"]\s*\)\.decode\s*\([^)]*\)\s*;?\s*\}\s*;?\s*/g,
      ''
    );
  }

  return { result, count };
}

const RAW_HTML_SKIP_TAGS = new Set(['script', 'style', 'b:skin', 'b:template-skin']);
const HTML_ENTITY_RE = /&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g;

function encodePlainNonAsciiSlice(slice: string): string {
  if (!NON_ASCII_RE.test(slice)) return slice;
  let out = '';
  for (const ch of slice) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && cp > 127 && !(cp >= 0xd800 && cp <= 0xdfff)) {
      out += `&#${cp};`;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Converts non-ASCII characters (code point > 127) in a text segment to decimal
 * numeric HTML/XML entities (&#CODEPOINT;) using full Unicode code points
 * (for...of + codePointAt(0)), preserving existing entities without double-escaping.
 */
function encodeNonAsciiTextToEntities(text: string): string {
  if (!text || !NON_ASCII_RE.test(text)) return text;

  let result = '';
  let lastIndex = 0;
  HTML_ENTITY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = HTML_ENTITY_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      result += encodePlainNonAsciiSlice(text.slice(lastIndex, match.index));
    }
    // Preserve existing HTML/XML entity verbatim (never double-escape)
    result += match[0];
    lastIndex = HTML_ENTITY_RE.lastIndex;
  }

  if (lastIndex < text.length) {
    result += encodePlainNonAsciiSlice(text.slice(lastIndex));
  }

  return result;
}

function findMarkupTagEnd(
  source: string,
  startIdx: number
): { endIdx: number; isSelfClosing: boolean } | null {
  let i = startIdx + 1;
  const len = source.length;
  let quote: '"' | "'" | null = null;

  while (i < len) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '>') {
      let j = i - 1;
      while (j > startIdx && /\s/.test(source[j])) j--;
      return { endIdx: i + 1, isSelfClosing: source[j] === '/' };
    }
    i++;
  }
  return null;
}

/**
 * Converts non-ASCII characters inside quoted attribute values of an opening tag
 * (e.g. title, placeholder, aria-label, alt, content) while preserving tag structure
 * and existing entities.
 */
function convertNonAsciiInOpenTag(openTag: string): string {
  if (!NON_ASCII_RE.test(openTag)) return openTag;
  let out = '';
  let i = 0;
  const len = openTag.length;

  while (i < len) {
    const ch = openTag[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const closeIdx = openTag.indexOf(quote, i + 1);
      if (closeIdx === -1) {
        out += openTag.slice(i);
        break;
      }
      const attrVal = openTag.slice(i + 1, closeIdx);
      out += quote + encodeNonAsciiTextToEntities(attrVal) + quote;
      i = closeIdx + 1;
      continue;
    }
    out += ch;
    i++;
  }

  return out;
}

/**
 * Safely converts non-ASCII characters (Bengali, Arabic, Hindi, symbols, emojis,
 * flag emojis, surrogate pairs, variation selectors) in outer visible HTML/XML
 * text and attribute values to decimal numeric entities (&#CODEPOINT;).
 * Leaves <script>, <style>, <b:skin>, <b:template-skin>, <![CDATA[...]]>,
 * <!-- ... --> comments, processing instructions, and existing entities untouched.
 */
export function convertNonAsciiHtmlToEntities(markup: string): string {
  if (!markup || !NON_ASCII_RE.test(markup)) return markup;

  let out = '';
  let pos = 0;
  const len = markup.length;

  while (pos < len) {
    const lt = markup.indexOf('<', pos);
    if (lt === -1) {
      out += encodeNonAsciiTextToEntities(markup.slice(pos));
      break;
    }

    if (lt > pos) {
      out += encodeNonAsciiTextToEntities(markup.slice(pos, lt));
    }

    // HTML/XML comment: <!-- ... -->
    if (markup.startsWith('<!--', lt)) {
      const endIdx = markup.indexOf('-->', lt + 4);
      const sliceEnd = endIdx === -1 ? len : endIdx + 3;
      out += markup.slice(lt, sliceEnd);
      pos = sliceEnd;
      continue;
    }

    // CDATA section: <![CDATA[ ... ]]>
    if (markup.startsWith('<![CDATA[', lt)) {
      const endIdx = markup.indexOf(']]>', lt + 9);
      const sliceEnd = endIdx === -1 ? len : endIdx + 3;
      out += markup.slice(lt, sliceEnd);
      pos = sliceEnd;
      continue;
    }

    // XML declaration / processing instruction: <?...?>
    if (markup.startsWith('<?', lt)) {
      const endIdx = markup.indexOf('?>', lt + 2);
      const sliceEnd = endIdx === -1 ? len : endIdx + 2;
      out += markup.slice(lt, sliceEnd);
      pos = sliceEnd;
      continue;
    }

    // Declarations such as <!DOCTYPE ...>
    if (markup.startsWith('<!', lt)) {
      const tagEnd = findMarkupTagEnd(markup, lt);
      const sliceEnd = tagEnd ? tagEnd.endIdx : len;
      out += markup.slice(lt, sliceEnd);
      pos = sliceEnd;
      continue;
    }

    // Closing tag: </tagName>
    if (markup[lt + 1] === '/') {
      const tagEnd = findMarkupTagEnd(markup, lt);
      const sliceEnd = tagEnd ? tagEnd.endIdx : len;
      out += markup.slice(lt, sliceEnd);
      pos = sliceEnd;
      continue;
    }

    // Opening or self-closing tag
    const nameMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>])/.exec(markup.slice(lt, lt + 80));
    if (!nameMatch) {
      out += '<';
      pos = lt + 1;
      continue;
    }

    const tagName = nameMatch[1].toLowerCase();
    const tagEnd = findMarkupTagEnd(markup, lt);
    if (!tagEnd) {
      out += markup.slice(lt);
      break;
    }

    // Never touch <script>, <style>, <b:skin>, or <b:template-skin> blocks
    if (RAW_HTML_SKIP_TAGS.has(tagName)) {
      if (tagEnd.isSelfClosing) {
        out += markup.slice(lt, tagEnd.endIdx);
        pos = tagEnd.endIdx;
        continue;
      }
      const closeRe = new RegExp(`</${tagName}\\s*>`, 'gi');
      closeRe.lastIndex = tagEnd.endIdx;
      const closeMatch = closeRe.exec(markup);
      if (closeMatch) {
        const blockEnd = closeMatch.index + closeMatch[0].length;
        out += markup.slice(lt, blockEnd);
        pos = blockEnd;
        continue;
      }
      out += markup.slice(lt);
      break;
    }

    out += convertNonAsciiInOpenTag(markup.slice(lt, tagEnd.endIdx));
    pos = tagEnd.endIdx;
  }

  return out;
}

