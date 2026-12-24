import DOMPurify from "dompurify";
import katex from "katex";
import { marked } from "marked";

marked.setOptions({
  gfm: true,
  breaks: true,
});

const FORBIDDEN_TAGS = [
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "base",
  "meta",
  "link",
  "style",
];

const FORBIDDEN_ATTR = [
  "onerror",
  "onload",
  "onclick",
  "onmouseover",
  "onmouseenter",
  "onfocus",
  "onblur",
  "onsubmit",
  "onchange",
  "oninput",
  "formaction",
];

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function sanitizeHtml(dirtyHtml: string): string {
  return DOMPurify.sanitize(dirtyHtml, {
    USE_PROFILES: { html: true, mathMl: true, svg: true },
    FORBID_TAGS: FORBIDDEN_TAGS,
    FORBID_ATTR: FORBIDDEN_ATTR,
    ALLOW_UNKNOWN_PROTOCOLS: false,
  });
}

function renderKatexPlaceholders(markdown: string): {
  processed: string;
  placeholders: Map<string, string>;
} {
  const placeholders = new Map<string, string>();
  let seq = 0;

  // Preserve fenced code blocks and inline code spans before math extraction
  const codePlaceholders = new Map<string, string>();
  let text = markdown.replace(/```[\s\S]*?```|`[^`\n]+`/g, (match) => {
    const token = `@@ODR_CODE_${seq++}@@`;
    codePlaceholders.set(token, match);
    return token;
  });

  // Display math $$...$$
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_full, expr: string) => {
    const token = `@@ODR_MATH_${seq++}@@`;
    try {
      const rendered = katex.renderToString(expr.trim(), {
        displayMode: true,
        throwOnError: false,
        output: "htmlAndMathml",
      });
      placeholders.set(token, `<div class="odr-katex-block my-3 overflow-x-auto">${rendered}</div>`);
    } catch {
      placeholders.set(token, `<pre>${escapeHtml(expr)}</pre>`);
    }
    return token;
  });

  // Inline math $...$ (avoid currency like $120 or $12.50)
  text = text.replace(/(^|[^\\$])\$(?!\d[\d.,]*(?:\s|$))([^$\n]+?)\$/g, (full, prefix: string, expr: string) => {
    const trimmed = expr.trim();
    if (!trimmed || /^\d+(?:[.,]\d+)?%?$/.test(trimmed)) {
      return full;
    }
    const token = `@@ODR_MATH_${seq++}@@`;
    try {
      const rendered = katex.renderToString(trimmed, {
        displayMode: false,
        throwOnError: false,
        output: "htmlAndMathml",
      });
      placeholders.set(token, rendered);
    } catch {
      placeholders.set(token, `<code>${escapeHtml(trimmed)}</code>`);
    }
    return `${prefix}${token}`;
  });

  for (const [token, code] of codePlaceholders.entries()) {
    text = text.split(token).join(code);
  }

  return { processed: text, placeholders };
}

export function renderSafeMarkdownWithKatex(markdown: string): string {
  const { processed, placeholders } = renderKatexPlaceholders(markdown);
  let html = marked.parse(processed, { async: false }) as string;
  for (const [token, mathHtml] of placeholders.entries()) {
    html = html.split(token).join(mathHtml);
  }
  return sanitizeHtml(html);
}
