import { toYtDlpUrl } from './platform.js';

describe('toYtDlpUrl', () => {
  it.each([
    ['https://vimeo.com/76979871', 'http://player.vimeo.com/video/76979871'],
    ['https://www.vimeo.com/76979871/', 'http://player.vimeo.com/video/76979871'],
    ['https://vimeo.com/76979871?share=copy#t=10s', 'http://player.vimeo.com/video/76979871'],
    ['https://vimeo.com/channels/staffpicks/76979871', 'http://player.vimeo.com/video/76979871'],
    ['https://vimeo.com/groups/shorts/videos/76979871', 'http://player.vimeo.com/video/76979871'],
    ['https://vimeo.com/showcase/123/video/76979871', 'http://player.vimeo.com/video/76979871'],
    ['https://vimeo.com/album/123/video/76979871', 'http://player.vimeo.com/video/76979871'],
    [
      'https://player.vimeo.com/video/76979871?autoplay=1',
      'http://player.vimeo.com/video/76979871',
    ],
  ])('sends the Vimeo video %s to the player', (url, expected) => {
    expect(toYtDlpUrl(url)).toBe(expected);
  });

  // The hash opens an unlisted video, so it must not leave over http.
  it.each([
    'https://vimeo.com/76979871/0a1b2c3d4e',
    'https://vimeo.com/76979871?h=0a1b2c3d4e',
    'https://player.vimeo.com/video/76979871?h=0a1b2c3d4e&autoplay=1',
  ])('keeps the unlisted link %s off http', (url) => {
    expect(toYtDlpUrl(url)).toBe(url);
  });

  it.each([
    'https://vimeo.com/ondemand/76979871',
    'https://vimeo.com/event/76979871',
    'https://vimeo.com/someone/review/76979871/0a1b2c3d4e',
    'https://vimeo.com/channels/staffpicks',
    'https://vimeo.com/76979871/not-a-hash',
    'https://notvimeo.com/76979871',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.reddit.com/r/videos/comments/6rrwyj/x/',
    'ytsearch5:https://vimeo.com/76979871',
    'cats',
  ])('does not change %s', (url) => {
    expect(toYtDlpUrl(url)).toBe(url);
  });
});
