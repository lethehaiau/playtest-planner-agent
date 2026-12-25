function appendInline(target, text) {
  const pattern = /\x60(?<code>[^\x60\n]+)\x60|\*\*(?<strong>[^*\n]+)\*\*|__(?<underlined>[^_\n]+)__|\*(?<emphasis>[^*\n]+)\*/g;
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    target.append(text.slice(offset, match.index));
    const { code, strong, underlined, emphasis } = match.groups;
    const inline = document.createElement(code ? 'code' : emphasis ? 'em' : 'strong');
    if (code) inline.textContent = code;
    else appendInline(inline, strong ?? underlined ?? emphasis);
    target.append(inline);
    offset = match.index + match[0].length;
  }
  target.append(text.slice(offset));
}

export function appendReplyText(target, text) {
  const paragraph = [];
  let activeList;
  let codeLines;

  function flushParagraph() {
    if (!paragraph.length) return;
    const node = document.createElement('p');
    appendInline(node, paragraph.join('\n'));
    target.append(node);
    paragraph.length = 0;
  }

  function flushCode() {
    const block = document.createElement('pre');
    const code = document.createElement('code');
    code.textContent = codeLines.join('\n');
    block.append(code);
    target.append(block);
    codeLines = undefined;
  }

  for (const line of text.replace(/\r\n?/g, '\n').trim().split('\n')) {
    if (/^ {0,3}\x60{3,}/.test(line)) {
      if (codeLines) flushCode();
      else {
        flushParagraph();
        activeList = undefined;
        codeLines = [];
      }
      continue;
    }
    if (codeLines) {
      codeLines.push(line);
      continue;
    }

    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    const listItem = /^\s*([-*+]|\d+\.)\s+(.+)$/.exec(line);
    if (listItem) {
      flushParagraph();
      const [ , marker, content] = listItem;
      const tag = marker.endsWith('.') ? 'OL' : 'UL';
      if (activeList?.tagName !== tag) {
        activeList = document.createElement(tag);
        if (tag === 'OL') activeList.start = Number.parseInt(marker, 10);
        target.append(activeList);
      }
      const item = document.createElement('li');
      appendInline(item, content);
      activeList.append(item);
      continue;
    }

    activeList = undefined;
    if (heading) {
      flushParagraph();
      const title = document.createElement('h3');
      appendInline(title, heading[1]);
      target.append(title);
    } else if (!line.trim()) {
      flushParagraph();
    } else {
      paragraph.push(line);
    }
  }
  if (codeLines) flushCode();
  flushParagraph();
}
