// @vitest-environment happy-dom
import { beforeAll, expect, it } from 'vitest';
import { drawBlurs, redactedWords } from './blur';

const EMAIL = '\uE000e12\uE001';
const drawn = () => new Promise((done) => setTimeout(done));
beforeAll(() => { document.body.innerHTML = `<p id="first">Ask ${EMAIL}</p>`; drawBlurs(); });
const marks = () => /[\uE000\uE001]|%EE%80/i.test(document.documentElement.outerHTML);

it('blurs what is on the page, what is added, and text that changes', async () => {
  expect(document.querySelector('#first .redacted')!.getAttribute('aria-label')).toBe('Hidden email');
  const box = document.createElement('div');
  box.innerHTML = `<b>To ${EMAIL} and ${EMAIL}</b><i>plain</i>`;
  document.body.append(box, `Loose ${EMAIL}`);
  await drawn();
  expect(box.querySelectorAll('.redacted')).toHaveLength(2);
  box.querySelector('i')!.firstChild!.nodeValue = `now ${EMAIL}`;
  await drawn();
  expect(box.querySelector('i .redacted')).not.toBeNull();
  expect(marks()).toBe(false);
});

it('says it in words in attributes and the title, and takes a hidden address off its link', async () => {
  const link = document.createElement('a');
  link.href = `https://example.com/${EMAIL}`; link.title = `Open ${EMAIL}`; link.textContent = EMAIL;
  document.body.append(link);
  document.title = `${EMAIL} - Yoke`;
  await drawn();
  expect(link.hasAttribute('href')).toBe(false);
  expect(link.title).toBe('Open hidden email');
  expect(document.title).toBe('hidden email - Yoke');
  link.setAttribute('aria-label', EMAIL);
  await drawn();
  expect(link.getAttribute('aria-label')).toBe('hidden email');
  expect(marks()).toBe(false);
});

it('leaves no half mark where only a first letter was kept', async () => {
  const mono = document.createElement('span');
  mono.textContent = '\uE000';
  document.body.append(mono);
  await drawn();
  expect(mono.textContent).toBe('');
  expect(redactedWords('plain')).toBe('plain');
});
