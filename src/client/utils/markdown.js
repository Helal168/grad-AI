export function escHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function renderInline(str) {
  let s = escHtml(str);
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  if (/مش متأكد|غير متأكد|not sure/i.test(s)) {
    s = s.replace(
      /(مش متأكد|غير متأكد|not sure)/gi,
      '<span class="unsure-tag">⚠ $1</span>'
    );
  }
  return s;
}

export function renderMarkdown(text) {
  const lines = String(text ?? "").replace(/\r/g, "").split("\n");
  let out = "";
  let list = null;
  let inCode = false;
  let codeBuf = "";

  const closeList = () => {
    if (list) {
      out += `</${list}>`;
      list = null;
    }
  };

  let quoteBuf = null; // lines of the current "> ..." blockquote
  const closeQuote = () => {
    if (quoteBuf) {
      out += `<blockquote>${renderMarkdown(quoteBuf.join("\n"))}</blockquote>`;
      quoteBuf = null;
    }
  };

  for (const raw of lines) {
    // Blockquote: "> text" (also a bare ">" while streaming). Inner lines are rendered recursively.
    const q = !inCode && raw.match(/^\s*>\s?(.*)$/);
    if (q) {
      closeList();
      (quoteBuf ??= []).push(q[1]);
      continue;
    }
    closeQuote();

    if (/^```/.test(raw)) {
      if (inCode) {
        out += `<pre><code>${escHtml(codeBuf)}</code></pre>`;
        codeBuf = "";
        inCode = false;
      } else {
        closeList();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeBuf += (codeBuf ? "\n" : "") + raw;
      continue;
    }

    const line = raw.trimEnd();
    if (/^\s*📚\s*المصدر:/.test(line)) {
      closeList();
      out += `<div class="cite-card"><span style="font-size:1.1em">📚</span><span>${renderInline(
        line.replace(/^\s*📚\s*/, "")
      )}</span></div>`;
      continue;
    }

    let m;
    if (/^\s*-{3,}\s*$/.test(line)) {
      closeList();
      out += "<hr>";
    } else if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) {
      if (list !== "ul") {
        closeList();
        out += "<ul>";
        list = "ul";
      }
      out += `<li>${renderInline(m[1])}</li>`;
    } else if ((m = line.match(/^\s*(\d+)[.)]\s+(.*)$/))) {
      if (list !== "ol") {
        closeList();
        out += "<ol>";
        list = "ol";
      }
      out += `<li>${renderInline(m[2])}</li>`;
    } else if ((m = line.match(/^#{1,4}\s+(.*)$/))) {
      closeList();
      out += `<h4>${renderInline(m[1])}</h4>`;
    } else if (line.trim() === "") {
      closeList();
    } else {
      closeList();
      out += `<p>${renderInline(line)}</p>`;
    }
  }

  closeList();
  closeQuote();
  if (inCode) {
    out += `<pre><code>${escHtml(codeBuf)}</code></pre>`;
  }
  return out;
}
