import { Song, MusicService } from './types';
import { getSpotifyTrack } from './services/spotify';
import { getAppleTrack } from './services/apple';
import { getYouTubeSong } from './services/youtube';
import { getTidalTrack } from './services/tidal';

export interface ResolvedLink {
  song: Song;
  service: Exclude<MusicService, 'all'>;
}

const SHORT_LINK_HOSTS = ['spotify.link', 'spoti.fi', 'apple.co', 'tidal.link'];

function parseUrl(input: string): URL | null {
  const trimmed = input.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    return new URL(trimmed);
  } catch {
    return null;
  }
}

async function expandShortLink(url: URL): Promise<URL> {
  if (!SHORT_LINK_HOSTS.includes(url.hostname)) return url;
  try {
    const response = await fetch(url.toString(), { redirect: 'follow' });
    return new URL(response.url);
  } catch (error) {
    console.error('Short link expansion failed:', error);
    return url;
  }
}

function getYouTubeVideoId(url: URL): string | null {
  const host = url.hostname.replace(/^www\.|^m\./, '');
  if (host === 'youtu.be') return url.pathname.slice(1).split('/')[0] || null;
  if (host !== 'youtube.com' && host !== 'music.youtube.com') return null;
  if (url.pathname === '/watch') return url.searchParams.get('v');
  const match = url.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]+)/);
  return match ? match[1] : null;
}

// Returns null when the input isn't a supported track link
export async function resolveLink(input: string): Promise<ResolvedLink | null> {
  const parsed = parseUrl(input);
  if (!parsed) return null;

  const url = await expandShortLink(parsed);
  const host = url.hostname.replace(/^www\./, '');

  if (host === 'open.spotify.com') {
    const match = url.pathname.match(/\/track\/([A-Za-z0-9]+)/);
    if (!match) return null;
    const song = await getSpotifyTrack(match[1]);
    return song ? { song, service: 'spotify' } : null;
  }

  if (host === 'music.apple.com' || host === 'itunes.apple.com') {
    const firstSegment = url.pathname.split('/')[1];
    const country = /^[a-z]{2}$/i.test(firstSegment) ? firstSegment : 'us';
    const trackId = url.searchParams.get('i') ?? url.pathname.match(/\/song\/(?:[^/]+\/)?(\d+)/)?.[1];
    if (!trackId) return null;
    const song = await getAppleTrack(trackId, country);
    return song ? { song, service: 'apple' } : null;
  }

  if (host === 'tidal.com' || host === 'listen.tidal.com') {
    const trackId = url.pathname.match(/^(?:\/browse)?\/track\/(\d+)/)?.[1];
    if (!trackId) return null;
    const song = await getTidalTrack(trackId);
    return song ? { song, service: 'tidal' } : null;
  }

  const videoId = getYouTubeVideoId(url);
  if (videoId) {
    const song = await getYouTubeSong(videoId);
    return song ? { song, service: 'youtube' } : null;
  }

  return null;
}

export function isLink(input: string): boolean {
  return parseUrl(input) !== null;
}
