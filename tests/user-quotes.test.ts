import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {userQuoteBoundaries} from '../ui/user-quotes.ts';

const render=(text:string,user=true)=>renderToStaticMarkup(React.createElement(Markdown,{remarkPlugins:[remarkGfm],children:user?userQuoteBoundaries(text):text}));

test('owner replies immediately after each quoted line render outside the quotes',()=>{
  const source='> Completed UI stages should be tracked separately\nDo it the way you proposed\n\n> Blue pulse and "Running" indicate an active turn\nLet us add a spinning indicator for clarity';
  const html=render(source);
  assert.equal((html.match(/<blockquote>/g)||[]).length,2);
  assert.match(html,/<p>Completed UI stages should be tracked separately<\/p>\n<\/blockquote>\n<p>Do it the way you proposed<\/p>/);
  assert.match(html,/<p>Blue pulse and &quot;Running&quot; indicate an active turn<\/p>\n<\/blockquote>\n<p>Let us add a spinning indicator for clarity<\/p>/);
  // Assistant/document Markdown keeps standard lazy blockquote continuation.
  assert.match(render('> Quote\nlazy continuation',false),/<blockquote>\n<p>Quote\nlazy continuation<\/p>\n<\/blockquote>/);
});

test('multiline, nested and separated quotes retain Markdown, links and owner lists',()=>{
  const html=render('> **First line**\n> Second [link](https://example.com)\n>\n> > Nested quote\nMy reply\n\n- First item\n- Second item');
  assert.match(html,/<strong>First line<\/strong>/);
  assert.match(html,/<a href="https:\/\/example.com">link<\/a>/);
  assert.match(html,/<blockquote>\n<p>Nested quote<\/p>\n<\/blockquote>\n<\/blockquote>\n<p>My reply<\/p>\n<ul>/);
  const separated='> Quote\n\nReply\n\n> Another quote\n';
  assert.equal(render(separated),render(separated,false));
});

test('fenced code, escaped markers and indented code never become chat quotes',()=>{
  for(const source of [
    '```text\n> literal\nreply\n```\n\n> Real quote\nOwner reply',
    '~~~~text\n> literal\n~~~\nreply\n~~~~',
    '    > literal\n    reply',
    '\\> literal\nreply',
    '`> literal`\nreply',
    '- Code:\n  ```\n  > literal\n  reply\n  ```',
  ]) {
    const html=render(source);
    if(source.includes('Real quote')) {
      assert.match(html,/<code class="language-text">&gt; literal\nreply\n<\/code>/);
      assert.match(html,/<\/blockquote>\n<p>Owner reply<\/p>/);
    } else assert.equal(html,render(source,false),source);
  }
});

test('code after a quote and quoted fenced code preserve their contents',()=>{
  assert.match(render('> Quote\n```\n> literal\nreply\n```'),/<\/blockquote>\n<pre><code>&gt; literal\nreply\n<\/code><\/pre>/);
  assert.match(render('> ```\n> > literal\n> reply\n> ```\nOwner'),/<pre><code>&gt; literal\nreply\n<\/code><\/pre>\n<\/blockquote>\n<p>Owner<\/p>/);
});

test('CRLF, Unicode, empty and ordinary messages keep their intended text',()=>{
  assert.equal(render('> Quote 🙂\r\nReply 👍'),render('> Quote 🙂\n\nReply 👍',false));
  for(const source of ['', 'Plain line\nNext line', '# Heading\n\n**Text**', '| A | B |\n| - | - |\n| 1 | 2 |'])assert.equal(render(source),render(source,false));
});
