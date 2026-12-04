import { describe, it, expect } from 'vitest';
import {
  roundRobin,
  bskyPostUrl,
  buildSeenFilter,
  seenFilterHas,
  clampSeeMoreEvery,
  clampSeeMoreSource,
  facetsToLinks,
  formatCount,
  formatRelativeTime,
  mergeSeenUris,
  isInjectableRawPost,
  isNsfwRawPost,
  normalizeTopic,
  embedMedia,
  rawMedia,
  rawQuote,
  rawReplyParent,
  seeMoreSources,
  sourceOfUri,
  type RawPostView,
} from '../../src/shared/bluesky.js';

function raw(overrides: Partial<RawPostView> = {}): RawPostView {
  return {
    uri: 'at://did:plc:abc/app.bsky.feed.post/3kxyz',
    author: { did: 'did:plc:abc', handle: 'alice.bsky.social' },
    record: { text: 'A perfectly ordinary post about woodworking.' },
    ...overrides,
  };
}

describe('bskyPostUrl', () => {
  it('builds a bsky.app permalink from the record key', () => {
    expect(bskyPostUrl('at://did:plc:abc/app.bsky.feed.post/3kxyz', 'alice.bsky.social'))
      .toBe('https://bsky.app/profile/alice.bsky.social/post/3kxyz');
  });
});

describe('isInjectableRawPost', () => {
  it('accepts a plain top-level post', () => {
    expect(isInjectableRawPost(raw())).toBe(true);
  });
  it('rejects replies', () => {
    expect(isInjectableRawPost(raw({ record: { text: 'long enough reply text here', reply: {} } }))).toBe(false);
  });
  it('rejects very short text-only posts but keeps short posts with media', () => {
    expect(isInjectableRawPost(raw({ record: { text: 'lol' } }))).toBe(false);
    expect(isInjectableRawPost(raw({ record: { text: 'lol' }, embed: { $type: 'app.bsky.embed.images#view', images: [] } }))).toBe(true);
  });  it('accepts a reply only when its parent came with it', () => {
    const parent = { $type: 'app.bsky.embed.record#viewRecord', uri: 'at://x:bob/app.bsky.feed.post/1', author: { did: 'x:bob', handle: 'bob' }, value: { text: 'the parent' } };
    const reply = { text: 'a reply with enough text to show', reply: { parent: { uri: parent.uri } } };
    expect(isInjectableRawPost(raw({ record: reply }))).toBe(false);
    expect(isInjectableRawPost(raw({ record: reply, reply: { parent } }))).toBe(true);
    expect(rawReplyParent(raw({ record: reply, reply: { parent } }))?.uri).toBe(parent.uri);
    expect(isInjectableRawPost(raw({ record: reply, reply: { parent: { $type: 'app.bsky.embed.record#viewNotFound' } } }))).toBe(false);
  });
  it('rejects posts moderation hid, but not ones whose author opted out of logged-out viewers', () => {
    expect(isInjectableRawPost(raw({ labels: [{ src: 'did:plc:mod', val: '!hide' }] }))).toBe(false);
    expect(isInjectableRawPost(raw({ author: { did: 'did:plc:abc', handle: 'a', labels: [{ src: 'did:plc:abc', val: '!no-unauthenticated' }] } }))).toBe(true);
  });
});

describe('isNsfwRawPost', () => {
  const MOD = 'did:plc:ar7c4by46qjdydhdevvrndac';
  it('is false for an unlabelled post', () => {
    expect(isNsfwRawPost(raw())).toBe(false);
  });
  it('flags self-labels and moderation labels on the post', () => {
    expect(isNsfwRawPost(raw({ labels: [{ src: 'did:plc:abc', val: 'porn' }] }))).toBe(true);
    expect(isNsfwRawPost(raw({ labels: [{ src: MOD, val: 'graphic-media' }] }))).toBe(true);
    expect(isNsfwRawPost(raw({ labels: [{ src: 'x:alice', val: 'x-possibly-sensitive' }] }))).toBe(true);
  });
  it('ignores labels that are not about adult or graphic content', () => {
    expect(isNsfwRawPost(raw({ labels: [{ src: MOD, val: 'bridged-from-bridgy-fed-activitypub' }] }))).toBe(false);
  });
  it('honours negations', () => {
    expect(isNsfwRawPost(raw({ labels: [{ src: MOD, val: 'sexual' }, { src: MOD, val: 'sexual', neg: true }] }))).toBe(false);
  });
  it('flags replies to NSFW posts', () => {
    expect(isNsfwRawPost(raw({ reply: { parent: {
      $type: 'app.bsky.embed.record#viewRecord', uri: 'at://x:bob/app.bsky.feed.post/1',
      author: { did: 'x:bob', handle: 'bob' }, labels: [{ src: 'x:bob', val: 'x-possibly-sensitive' }],
    } } }))).toBe(true);
  });
  it('flags adult accounts and quotes of NSFW posts', () => {
    expect(isNsfwRawPost(raw({ author: { did: 'did:plc:abc', handle: 'a', labels: [{ src: MOD, val: 'porn' }] } }))).toBe(true);
    expect(isNsfwRawPost(raw({ embed: { $type: 'app.bsky.embed.record#view', record: {
      $type: 'app.bsky.embed.record#viewRecord', uri: 'at://did:plc:q/app.bsky.feed.post/1',
      author: { did: 'did:plc:q', handle: 'q' }, labels: [{ src: 'did:plc:q', val: 'nudity' }],
    } } }))).toBe(true);
  });
});

describe('facetsToLinks', () => {
  it('converts UTF-8 byte offsets to UTF-16 offsets past multi-byte characters', () => {
    const text = 'café 🎉 see example.com now';
    const enc = new TextEncoder();
    const byteStart = enc.encode('café 🎉 see ').length;
    const byteEnd = byteStart + enc.encode('example.com').length;
    const links = facetsToLinks(text, [{
      index: { byteStart, byteEnd },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://example.com' }],
    }]);
    expect(links).toHaveLength(1);
    expect(text.slice(links[0].start, links[0].end)).toBe('example.com');
    expect(links[0].href).toBe('https://example.com');
  });
  it('maps mentions and tags to bsky.app and drops non-https links', () => {
    const links = facetsToLinks('@bob #wood bad', [
      { index: { byteStart: 0, byteEnd: 4 }, features: [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:bob' }] },
      { index: { byteStart: 5, byteEnd: 10 }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'wood' }] },
      { index: { byteStart: 11, byteEnd: 14 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'javascript:alert(1)' }] },
    ]);
    expect(links.map(l => l.href)).toEqual([
      'https://bsky.app/profile/did:plc:bob',
      'https://bsky.app/hashtag/wood',
    ]);
  });
  it('drops out-of-range and overlapping facets', () => {
    const links = facetsToLinks('hello world', [
      { index: { byteStart: 0, byteEnd: 5 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://a.com' }] },
      { index: { byteStart: 3, byteEnd: 8 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://b.com' }] },
      { index: { byteStart: 6, byteEnd: 99 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://c.com' }] },
    ]);
    expect(links.map(l => l.href)).toEqual(['https://a.com']);
  });
});

describe('rawMedia', () => {
  it('caps images at four', () => {
    const images = Array.from({ length: 6 }, (_, i) => ({ thumb: `https://cdn/${i}` }));
    expect(rawMedia(raw({ embed: { $type: 'app.bsky.embed.images#view', images } })).images).toHaveLength(4);
  });
  it('uses the video thumbnail as poster and keeps the playlist', () => {
    const m = rawMedia(raw({ embed: { $type: 'app.bsky.embed.video#view', thumbnail: 'https://cdn/t', playlist: 'https://video/p.m3u8', alt: 'A creek', aspectRatio: { width: 16, height: 9 } } }));
    expect(m).toEqual({ images: [{ thumb: 'https://cdn/t', alt: 'A creek', aspectRatio: { width: 16, height: 9 } }], isVideo: true, videoUrl: 'https://video/p.m3u8', isGif: false, external: null });
  });
  it("takes an X video's MP4 and GIF presentation", () => {
    const m = rawMedia(raw({ embed: { $type: 'app.bsky.embed.video#view', thumbnail: 'https://pbs/t', mp4: 'https://video.twimg.com/v.mp4', presentation: 'gif' } }));
    expect(m).toMatchObject({ isVideo: true, videoUrl: 'https://video.twimg.com/v.mp4', isGif: true });
  });
  it('unwraps recordWithMedia', () => {
    const m = rawMedia(raw({ embed: { $type: 'app.bsky.embed.recordWithMedia#view', media: { $type: 'app.bsky.embed.external#view', external: { uri: 'https://x.org', title: 'T' } } } }));
    expect(m.external?.uri).toBe('https://x.org');
  });
});

describe('formatting', () => {
  const now = Date.parse('2026-10-22T12:00:00Z');
  it('formats relative times like X', () => {
    expect(formatRelativeTime('2026-10-22T11:59:30Z', now)).toBe('30s');
    expect(formatRelativeTime('2026-10-22T11:15:00Z', now)).toBe('45m');
    expect(formatRelativeTime('2026-10-22T09:00:00Z', now)).toBe('3h');
    expect(formatRelativeTime('not a date', now)).toBe('');
  });
  it('formats counts like X', () => {
    expect(formatCount(0)).toBe('');
    expect(formatCount(999)).toBe('999');
    expect(formatCount(1200)).toBe('1.2K');
    expect(formatCount(34567)).toBe('34K');
    expect(formatCount(1_500_000)).toBe('1.5M');
  });
  it('normalizes topics', () => {
    expect(normalizeTopic('  wood   working ')).toBe('wood working');
    expect(normalizeTopic('x'.repeat(100))).toHaveLength(60);
  });

  describe('rawQuote', () => {
    const quoted = {
      $type: 'app.bsky.embed.record#viewRecord',
      uri: 'at://did:plc:bob/app.bsky.feed.post/3kq',
      author: { did: 'did:plc:bob', handle: 'bob.bsky.social' },
      value: { text: 'the quoted post' },
      embeds: [{ $type: 'app.bsky.embed.images#view', images: [{ thumb: 'https://cdn.bsky.app/t.jpg' }] }],
    };

    it('finds the quoted post of a plain quote and of a quote with media', () => {
      expect(rawQuote(raw({ embed: { $type: 'app.bsky.embed.record#view', record: quoted } }))).toBe(quoted);
      const withMedia = raw({
        embed: {
          $type: 'app.bsky.embed.recordWithMedia#view',
          media: { $type: 'app.bsky.embed.images#view', images: [{ thumb: 'https://cdn.bsky.app/own.jpg' }] },
          record: { $type: 'app.bsky.embed.record#view', record: quoted },
        },
      });
      expect(rawQuote(withMedia)).toBe(quoted);
      // The outer post's media stays its own; the quote's media comes from its embeds.
      expect(rawMedia(withMedia).images.map(i => i.thumb)).toEqual(['https://cdn.bsky.app/own.jpg']);
      expect(embedMedia(quoted.embeds[0]).images.map(i => i.thumb)).toEqual(['https://cdn.bsky.app/t.jpg']);
    });

    it('marks deleted, blocked and detached quotes unavailable', () => {
      for (const $type of ['app.bsky.embed.record#viewNotFound', 'app.bsky.embed.record#viewBlocked', 'app.bsky.embed.record#viewDetached']) {
        expect(rawQuote(raw({ embed: { $type: 'app.bsky.embed.record#view', record: { $type } } }))).toBe('unavailable');
      }
    });

    it('ignores posts without a quote and quoted feeds or lists', () => {
      expect(rawQuote(raw())).toBeNull();
      expect(rawQuote(raw({ embed: { $type: 'app.bsky.embed.record#view', record: { $type: 'app.bsky.feed.defs#generatorView' } } }))).toBeNull();
    });
  });

  it('clamps the see-more ceiling to 1 in 3 .. 1 in 10, defaulting to 1 in 4', () => {
    expect(clampSeeMoreEvery(undefined)).toBe(1);
    expect(clampSeeMoreEvery('3')).toBe(1);
    expect(clampSeeMoreEvery(0)).toBe(1);
    expect(clampSeeMoreEvery(1)).toBe(1);
    expect(clampSeeMoreEvery(2)).toBe(2);
    expect(clampSeeMoreEvery(7.4)).toBe(7);
    expect(clampSeeMoreEvery(50)).toBe(10);
  });

  it('merges seen post URIs without duplicates, newest last, capped', () => {
    expect(mergeSeenUris(['a', 'b'], ['c'])).toEqual(['a', 'b', 'c']);
    // Seeing a post again moves it to the newest end, so it outlives the cap longer.
    expect(mergeSeenUris(['a', 'b', 'c'], ['a', 'c', 'c'])).toEqual(['b', 'a', 'c']);
    expect(mergeSeenUris(['a', 'b', 'c'], ['d', 'e'], 3)).toEqual(['c', 'd', 'e']);
    expect(mergeSeenUris([], [])).toEqual([]);
  });

  it('maps the "Draw from" setting to request sources, defaulting to both', () => {
    expect(seeMoreSources('bluesky')).toEqual(['bluesky']);
    expect(seeMoreSources('x')).toEqual(['x']);
    expect(seeMoreSources('both')).toEqual(['bluesky', 'x']);
    expect(clampSeeMoreSource('x')).toBe('x');
    expect(clampSeeMoreSource('both')).toBe('both');
    expect(clampSeeMoreSource(undefined)).toBe('both');
    expect(clampSeeMoreSource('threads')).toBe('both');
  });

  it('tells X posts (from xstream) from Bluesky posts by URI', () => {
    expect(sourceOfUri('at://x:elonmusk/com.x.feed.post/2115503730368061688')).toBe('x');
    expect(sourceOfUri('at://did:plc:abc/app.bsky.feed.post/3kxyz')).toBe('bluesky');
  });
});

describe('buildSeenFilter', () => {
  const uris = ['at://did:plc:abc/app.bsky.feed.post/3kxyz', 'at://x:bob/app.bsky.feed.post/2115625912641388820', 'at://did:plc:é/app.bsky.feed.post/1'];
  it('is null when nothing has been seen', () => {
    expect(buildSeenFilter([])).toBeNull();
  });
  it('matches the bits the worker computes (SeenFilter in workers/worker_bluesky_search.py)', () => {
    // Verified against the Python implementation; a change here breaks the
    // backend's skipping silently, so change both sides together.
    expect(buildSeenFilter(uris)).toEqual({ m: 64, k: 15, bits: 'nuT+/8iTdEk=' });
  });
  it('contains every member and few non-members at the 3,000-post cap', () => {
    const seen = Array.from({ length: 3000 }, (_, i) => `at://did:plc:u${i}/app.bsky.feed.post/r${i}`);
    const f = buildSeenFilter(seen)!;
    expect(f.bits.length).toBeLessThan(5000);
    expect(seen.every(u => seenFilterHas(f, u))).toBe(true);
    const others = Array.from({ length: 5000 }, (_, i) => `at://did:plc:other${i}/app.bsky.feed.post/z${i}`);
    expect(others.filter(u => seenFilterHas(f, u)).length / others.length).toBeLessThan(0.02);
  });
});


describe('roundRobin', () => {
  it('interleaves groups', () => {
    expect(roundRobin([['a1', 'a2'], ['b1'], ['c1', 'c2', 'c3']])).toEqual(['a1', 'b1', 'c1', 'a2', 'c2', 'c3']);
  });
});
