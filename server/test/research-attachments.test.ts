import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { InputError } from '@forgestead/agent-core/platform/input-error.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { contentType, imageType, MAX_FILES, ResearchAttachments } from '../src/research/attachments.ts';

/** Java `ResearchAttachmentsTest` 를 옮긴 것 + 임시 파일 정리. */
const bytes = (text: string) => new TextEncoder().encode(text);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1]);

let dir: string;
let now: number;
let a: ResearchAttachments;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dev-agent-attach-'));
  now = Date.now();
  a = new ResearchAttachments(dir, () => now);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('질의 첨부 이미지', () => {
  test('이름이 아니라 내용으로 이미지를 알아본다', () => {
    expect(imageType(PNG)).toBe('png');
    expect(imageType(JPG)).toBe('jpg');
    expect(imageType(bytes('GIF89a......'))).toBe('gif');
    expect(imageType(bytes('RIFF\0\0\0\0WEBPVP8 '))).toBe('webp');
    expect(imageType(bytes('<svg onload=alert(1)>....'))).toBeNull();
    expect(imageType(bytes('#!/bin/sh\nrm -rf /\n'))).toBeNull();
    expect(imageType(new Uint8Array(3))).toBeNull();
    expect(imageType(null)).toBeNull();
  });

  test('올려 둔 이미지는 접수 때 질의 폴더로 옮겨진다', () => {
    const s1 = a.stage(PNG);
    const s2 = a.stage(JPG);
    expect(s1.endsWith('.png') && s2.endsWith('.jpg')).toBe(true);
    expect(a.check([s1, ` ${s2}`, s1, ''])).toEqual([s1, s2]); // 중복·빈 값은 정리

    expect(a.claim(7, [s1, s2])).toEqual(['1.png', '2.jpg']);
    expect(a.file(7, '1.png')).not.toBeNull();
    expect(existsSync(join(dir, 'tmp', s1))).toBe(false); // 임시 파일은 옮겨졌다

    const note = a.promptNote({ id: 7, attachments: '1.png,2.jpg' });
    expect(note).toContain('Read 도구');
    expect(note).toContain('/7/1.png');
    expect(note).toContain('/7/2.jpg');
    expect(note).not.toContain('\\');
    expect(a.promptNote({ id: 7, attachments: null })).toBe('');
    expect(a.promptNote({ id: 7, attachments: '9.png' })).toBe(''); // 지워진 파일은 건너뛴다
  });

  test('질의 폴더를 찾고 지운다', () => {
    expect(a.jobIds()).toEqual([]);
    a.claim(7, [a.stage(PNG)]);
    a.claim(12, [a.stage(PNG), a.stage(JPG)]);
    a.stage(PNG); // 접수 전 임시 파일(tmp)은 질의 폴더가 아니다
    expect(a.jobIds().sort((x, y) => x - y)).toEqual([7, 12]);

    expect(a.delete(12)).toBe(true);
    expect(a.file(12, '1.png')).toBeNull();
    expect(existsSync(join(dir, '12'))).toBe(false);
    expect(a.jobIds()).toEqual([7]);
    expect(a.file(7, '1.png')).not.toBeNull(); // 다른 질의 것은 그대로
    expect(a.delete(999)).toBe(true); // 없는 폴더는 이미 정리된 것으로
  });

  test('이미지가 아닌 것, 꾸며 낸 이름, 너무 많은 파일을 거부한다', () => {
    expect(() => a.stage(bytes('hello world, not an image'))).toThrow(InputError);
    expect(() => a.stage(new Uint8Array(0))).toThrow(InputError);
    expect(() => a.stage(null)).toThrow(InputError);
    expect(() => a.check(['../../.env'])).toThrow(InputError);
    expect(() => a.check(['00000000-0000-0000-0000-000000000000.png'])).toThrow(InputError); // 올린 적 없는 이름
    expect(a.file(7, '../1.png')).toBeNull();
    expect(a.file(7, '1.exe')).toBeNull();
    expect(a.file(-1, '1.png')).toBeNull();

    const many: string[] = [];
    for (let i = 0; i <= MAX_FILES; i++) {
      many.push(a.stage(PNG));
    }
    expect(() => a.check(many)).toThrow(InputError);
  });

  test('10MB 를 넘는 이미지는 받지 않는다', () => {
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    big.set(PNG);
    expect(() => a.stage(big)).toThrow('이미지가 너무 큽니다(10MB 이내).');
  });

  test('접수되지 않고 하루 넘게 남은 임시 파일은 다음에 올릴 때 지운다', () => {
    const old = a.stage(PNG);
    const fresh = a.stage(PNG);
    const twoDaysAgo = new Date(now - 2 * 24 * 60 * 60 * 1000);
    utimesSync(join(dir, 'tmp', old), twoDaysAgo, twoDaysAgo);

    const added = a.stage(JPG);
    expect(readdirSync(join(dir, 'tmp')).sort()).toEqual([fresh, added].sort());
  });

  test('폴더 나이: 읽지 못하면 지금', () => {
    a.claim(7, [a.stage(PNG)]);
    expect(Math.abs(a.folderTime(7) - Date.now())).toBeLessThan(60_000);
    expect(a.folderTime(999)).toBe(now);
  });

  test('응답의 Content-Type', () => {
    expect(contentType('1.png')).toBe('image/png');
    expect(contentType('2.jpg')).toBe('image/jpeg');
    expect(contentType('3.webp')).toBe('image/webp');
  });
});
