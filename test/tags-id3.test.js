'use strict';
const { describe, it, before } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const NodeID3 = require('node-id3');

const tags = require('../src/backend/tags');
const repair = require('../src/backend/repair');

const B = tags.id3bin;
let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-id3-')); });
function fresh(name = `t${Math.random().toString(36).slice(2)}.mp3`) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00])); // fake mpeg frame
  return p;
}
function framesOf(p) { return B.loadId3Frames(p).frames; }
function idsOf(p) { return framesOf(p).map(f => f.id); }
function textsOf(p, id) {
  return framesOf(p).filter(f => f.id === id).map(f => {
    const enc = f.data[0];
    let off = 1;
    let s = f.data.slice(off);
    if (enc === 1) {
      if (s[0] === 0xff && s[1] === 0xfe) s = s.slice(2);
      return s.toString('utf16le').replace(/\0+$/, '');
    }
    return s.toString('utf8').replace(/\0+$/, '');
  });
}

describe('id3 splicer tag writes', () => {
  it('writes and reads back all mapped fields incl. TPE2/TPOS/sorts/UFID', async () => {
    const p = fresh();
    const ok = await tags.writeTags(p, {
      title: 'T', artist: 'A', album: 'B', albumartist: 'AA',
      tracknumber: '3/12', discnumber: '1/2', date: '1997-05-03',
      genre: ['Rock', 'Pop'], label: 'L', bpm: '120', isrc: 'US-AAA-00-00001',
      titlesort: 'TS', artistsort: 'AS', albumsort: 'BS', albumartistsort: 'AAS',
      musicbrainz_albumid: 'mb-al', musicbrainz_trackid: 'mb-tr',
    });
    assert.strictEqual(ok, true);
    const ids = idsOf(p);
    for (const id of ['TIT2', 'TPE1', 'TALB', 'TPE2', 'TRCK', 'TPOS', 'TYER', 'TCON', 'TPUB', 'TBPM', 'TSRC', 'TSOT', 'TSOP', 'TSOA', 'TSO2', 'TXXX', 'UFID']) {
      assert.ok(ids.includes(id), `missing ${id} in ${ids}`);
    }
    assert.deepStrictEqual(textsOf(p, 'TPE2'), ['AA']);
    assert.deepStrictEqual(textsOf(p, 'TPOS'), ['1/2']);
    assert.deepStrictEqual(textsOf(p, 'TCON'), ['Rock; Pop']);
    const txxx = framesOf(p).filter(f => f.id === 'TXXX').map(f => B.parseTxxxDesc(f.data));
    assert.ok(txxx.includes('MusicBrainz Album Id'), txxx);
    const ufid = framesOf(p).find(f => f.id === 'UFID');
    assert.strictEqual(B.parseUfidOwner(ufid.data), 'http://musicbrainz.org');
    assert.strictEqual(ufid.data.slice(ufid.data.indexOf(0) + 1).toString(), 'mb-tr');
  });

  it('deletes single fields without touching siblings', async () => {
    const p = fresh();
    await tags.writeTags(p, { title: 'T', artist: 'A', album: 'B' });
    assert.deepStrictEqual(textsOf(p, 'TIT2'), ['T']);
    await tags.writeTags(p, { title: '' });
    assert.ok(!idsOf(p).includes('TIT2'));
    assert.deepStrictEqual(textsOf(p, 'TPE1'), ['A']);
    assert.deepStrictEqual(textsOf(p, 'TALB'), ['B']);
  });

  it('preserves foreign COMM/TXXX/UFID frames across writes', async () => {
    const p = fresh();
    await tags.writeTags(p, { title: 'T', comment: 'ours', musicbrainz_albumid: 'x' });
    // add foreign frames directly
    const tag = B.loadId3Frames(p);
    tag.frames.push({ id: 'COMM', data: B.commFrameData('fra', 'iTunes', 'bonjour', 3) });
    tag.frames.push({ id: 'TXXX', data: B.txxxFrameData('CUSTOM', 'keepme', 3) });
    tag.frames.push({ id: 'UFID', data: Buffer.concat([Buffer.from('other-owner'), Buffer.from([0]), Buffer.from('id!')]) });
    B.storeId3Frames(p, tag);
    await tags.writeTags(p, { title: 'T2', comment: 'ours2' });
    const fr = framesOf(p);
    const comms = fr.filter(f => f.id === 'COMM').map(f => B.parseCommSlot(f.data));
    assert.ok(comms.some(c => c.desc === 'iTunes'), JSON.stringify(comms));
    assert.ok(comms.some(c => !c.desc), 'own COMM slot kept');
    const descs = fr.filter(f => f.id === 'TXXX').map(f => B.parseTxxxDesc(f.data));
    assert.ok(descs.includes('CUSTOM') && descs.includes('MusicBrainz Album Id'), descs);
    const owners = fr.filter(f => f.id === 'UFID').map(f => B.parseUfidOwner(f.data));
    assert.ok(owners.includes('other-owner'), owners);
  });

  it('keeps v2.4 tags v2.4 and uses TDRC', async () => {
    const p = fresh();
    const audio = fs.readFileSync(p);
    const tdrc = { id: 'TDRC', data: Buffer.concat([Buffer.from([3]), Buffer.from('2001', 'utf8')]) };
    const h = Buffer.alloc(10);
    const body = Buffer.concat([Buffer.from('TDRC'), Buffer.from([0, 0, 0, 4]), Buffer.from([0, 0]), tdrc.data]);
    h.write('ID3', 0, 3, 'latin1'); h[3] = 4; h[4] = 0; h[5] = 0;
    Buffer.from([(body.length >> 21) & 0x7f, (body.length >> 14) & 0x7f, (body.length >> 7) & 0x7f, body.length & 0x7f]).copy(h, 6);
    fs.writeFileSync(p, Buffer.concat([h, body, audio]));
    await tags.writeTags(p, { title: 'V4', date: '2005' });
    const tag = B.loadId3Frames(p);
    assert.strictEqual(tag.ver, 4);
    assert.ok(tag.frames.some(f => f.id === 'TDRC'));
    assert.ok(!tag.frames.some(f => f.id === 'TYER'));
    assert.deepStrictEqual(textsOf(p, 'TIT2'), ['V4']);
  });
});

describe('id3 embedded lyrics', () => {
  it('writes USLT+SYLT and deletes them', async () => {
    const p = fresh();
    await tags.writeTags(p, { title: 'T' });
    const [ok, reason] = await tags.writeLyrics(p, '[00:01.00]hello\n[00:02.00]world', null);
    assert.strictEqual(ok, true, reason);
    const ids = idsOf(p);
    assert.ok(ids.includes('USLT') && ids.includes('SYLT'), ids);
    const [ok2] = await tags.writeLyrics(p, '', null);
    assert.strictEqual(ok2, true);
    const ids2 = idsOf(p);
    assert.ok(!ids2.includes('USLT') && !ids2.includes('SYLT'));
    assert.ok(ids2.includes('TIT2'));
  });
  it('refuses to create a tag container', async () => {
    const p = fresh();
    const [ok, reason] = await tags.writeLyrics(p, 'hello', false);
    assert.strictEqual(ok, false);
    assert.match(reason, /no tags/);
  });
});

describe('picture type', () => {
  it('flips the APIC type byte in place', async () => {
    const p = fresh();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const tag = { ver: 3, flags: 0, frames: [{ id: 'TIT2', data: Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from('T', 'utf16le')]) }], audioOffset: 0, full: fs.readFileSync(p) };
    tag.frames.push({ id: 'APIC', data: B.apicFrameData('image/png', 3, '', png, 3) });
    B.storeId3Frames(p, tag);
    const [ok, reason] = await tags.setPictureType(p, 8, 0);
    assert.strictEqual(ok, true, reason);
    const apic = B.loadId3Frames(p).frames.find(f => f.id === 'APIC');
    assert.strictEqual(B.parseApic(apic.data).type, 8);
    assert.deepStrictEqual(B.parseApic(apic.data).mime, 'image/png');
    assert.ok(idsOf(p).includes('TIT2'));
  });
});

describe('repair', () => {  it('detects and removes shadowing TXXX frames, keeps the standard one', () => {
    const p = fresh();
    const tag = { ver: 3, flags: 0, frames: [], audioOffset: 0, full: fs.readFileSync(p) };
    const t = (s) => Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
    tag.frames.push({ id: 'TSSE', data: t('LAME') });
    tag.frames.push({ id: 'TXXX', data: B.txxxFrameData('ENCODER', 'shadow', 3) });
    tag.frames.push({ id: 'TXXX', data: B.txxxFrameData('ALBUM_ARTIST', 'keep', 3) });
    B.storeId3Frames(p, tag);
    const rec = repair.scanFile(p);
    assert.deepStrictEqual(rec.tag_keys, ['ENCODER']);
    const out = repair.repairFile(p);
    assert.strictEqual(out.repaired, true);
    const descs = B.loadId3Frames(p).frames.filter(f => f.id === 'TXXX').map(f => B.parseTxxxDesc(f.data));
    assert.ok(!descs.includes('ENCODER') && descs.includes('ALBUM_ARTIST'), descs);
    assert.ok(B.loadId3Frames(p).frames.some(f => f.id === 'TSSE'));
  });
  it('fixes empty APIC MIME types', () => {
    const p = fresh();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55]);
    const tag = { ver: 3, flags: 0, frames: [], audioOffset: 0, full: fs.readFileSync(p) };
    tag.frames.push({ id: 'APIC', data: Buffer.concat([Buffer.from([0]), Buffer.from([0]), Buffer.from([3]), Buffer.from([0]), jpeg]) });
    B.storeId3Frames(p, tag);
    assert.deepStrictEqual(repair.scanFile(p).covers, [0]);
    assert.strictEqual(repair.repairFile(p).repaired, true);
    const apic = B.loadId3Frames(p).frames.find(f => f.id === 'APIC');
    assert.strictEqual(B.parseApic(apic.data).mime, 'image/jpeg');
    assert.deepStrictEqual(apic.data.slice(B.parseApic(apic.data).imgStart), jpeg);
  });
  it('scanPaths drafts issues read-only and reports progress', () => {
    const p = fresh();
    const tag = { ver: 3, flags: 0, frames: [], audioOffset: 0, full: fs.readFileSync(p) };
    const t = (s) => Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
    tag.frames.push({ id: 'TSSE', data: t('LAME') });
    tag.frames.push({ id: 'TXXX', data: B.txxxFrameData('ENCODER', 'shadow', 3) });
    B.storeId3Frames(p, tag);
    const clean = fresh();
    const seen = [];
    const { summary, records } = repair.scanPaths([p, clean], (done, total) => seen.push([done, total]));
    assert.strictEqual(summary.scanned, 2);
    assert.strictEqual(summary.files_with_issues, 1);
    assert.strictEqual(summary.tag_keys, 1);
    assert.deepStrictEqual(seen, [[1, 2], [2, 2]]);
    assert.strictEqual(records[0].tag_keys.length, 1);
    assert.strictEqual(records[1].tag_keys.length, 0);
    // read-only draft: the shadowing frame survives until repair_file runs
    assert.ok(B.loadId3Frames(p).frames.some(f => f.id === 'TXXX'));
  });
  it('handles large audio without loading it all (streaming store)', async () => {
    const p = path.join(dir, 'big.mp3');
    fs.writeFileSync(p, Buffer.alloc(8 * 1024 * 1024));
    assert.strictEqual(await tags.writeTags(p, { title: 'Big', artist: 'A' }), true);
    assert.ok(fs.statSync(p).size > 8 * 1024 * 1024);
    assert.strictEqual(repair.scanFile(p).error, '');
    assert.strictEqual(await tags.writeTags(p, { composer: 'C' }), true);
    const tag = B.loadId3Frames(p);
    const fd = fs.openSync(p, 'r');
    const audio = Buffer.alloc(fs.statSync(p).size - tag.audioOffset);
    fs.readSync(fd, audio, 0, audio.length, tag.audioOffset);
    fs.closeSync(fd);
    assert.strictEqual(audio.length, 8 * 1024 * 1024);
    assert.ok(audio.every(b => b === 0));
    assert.ok(tag.frames.some(f => f.id === 'TIT2'));
  });
});

describe('tag reading in a CommonJS process (Electron main runtime)', () => {
  it('reads tags via dynamic import() of the ESM-only music-metadata entry', () => {
    const p = path.join(dir, 'cjs.mp3');
    fs.writeFileSync(p, Buffer.alloc(4096));
    assert.strictEqual(NodeID3.write({ title: 'Hello', artist: 'Singer', album: 'Record', trackNumber: '2/10', year: '1999' }, p), true);
    const mod = JSON.stringify(path.join(__dirname, '..', 'src', 'backend', 'tags.js'));
    const script = `
      const tags = require(${mod});
      tags.readInfo(process.argv[1]).then(i => {
        console.log(JSON.stringify({ backend: i.backend, error: i.error, values: i.values }));
      });
    `;
    const out = execFileSync(process.execPath, ['-e', script, p], {
      encoding: 'utf8', cwd: path.join(__dirname, '..'),
    });
    const info = JSON.parse(out.trim());
    assert.strictEqual(info.backend, 'id3');
    assert.strictEqual(info.error, null);
    assert.deepStrictEqual(info.values.title, ['Hello']);
    assert.deepStrictEqual(info.values.artist, ['Singer']);
    assert.deepStrictEqual(info.values.tracknumber, ['2/10']);
  });
});
