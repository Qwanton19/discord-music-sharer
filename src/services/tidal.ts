import { Song } from '../types';

const API_BASE = 'https://openapi.tidal.com/v2';
const COUNTRY = 'US';
const DETAIL_INCLUDE = 'artists,albums,albums.coverArt';
const FALLBACK_INCLUDE = 'artists,albums';

let cachedToken: { token: string; expiresAt: number } | null = null;
let warnedMissingCredentials = false;

interface Resource {
  id: string;
  type: string;
  attributes?: any;
  relationships?: Record<string, { data?: Array<{ id: string; type: string }> | { id: string; type: string } | null }>;
}

interface Document {
  data: Resource | Resource[];
  included?: Resource[];
}

function hasCredentials(): boolean {
  if (process.env.TIDAL_CLIENT_ID && process.env.TIDAL_CLIENT_SECRET) return true;
  if (!warnedMissingCredentials) {
    console.log('Tidal: TIDAL_CLIENT_ID / TIDAL_CLIENT_SECRET not set, skipping Tidal lookups');
    warnedMissingCredentials = true;
  }
  return false;
}

async function getAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now()) {
    return cachedToken.token;
  }

  const clientId = process.env.TIDAL_CLIENT_ID!;
  const clientSecret = process.env.TIDAL_CLIENT_SECRET!;
  const response = await fetch('https://auth.tidal.com/v1/oauth2/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
    },
    body: 'grant_type=client_credentials'
  });

  if (!response.ok) {
    throw new Error(`Tidal auth failed: ${response.status} ${response.statusText}`);
  }

  const data = await response.json() as { access_token: string; expires_in: number };
  cachedToken = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in - 60) * 1000
  };
  return data.access_token;
}

async function tidalGet(path: string, params: Record<string, string>): Promise<Response> {
  const token = await getAccessToken();
  const query = new URLSearchParams({ countryCode: COUNTRY, ...params });
  return fetch(`${API_BASE}${path}?${query}`, {
    headers: {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/vnd.api+json'
    }
  });
}

// Retries without nested cover art include in case the API rejects it
async function getWithDetails(path: string, params: Record<string, string>): Promise<Document | null> {
  let response = await tidalGet(path, { ...params, include: DETAIL_INCLUDE });
  if (response.status === 400) {
    response = await tidalGet(path, { ...params, include: FALLBACK_INCLUDE });
  }
  if (!response.ok) {
    console.log(`Tidal: ${path} failed with status ${response.status}`);
    return null;
  }
  return await response.json() as Document;
}

function relatedIds(resource: Resource, name: string): string[] {
  const data = resource.relationships?.[name]?.data;
  if (!data) return [];
  return (Array.isArray(data) ? data : [data]).map(d => d.id);
}

function pickCoverUrl(artwork: Resource | undefined): string | undefined {
  const files: Array<{ href: string; meta?: { width?: number } }> = artwork?.attributes?.files ?? [];
  if (files.length === 0) return undefined;
  // Closest to 640px wide, matching the size Spotify thumbnails use
  const sorted = [...files].sort((a, b) =>
    Math.abs((a.meta?.width ?? 0) - 640) - Math.abs((b.meta?.width ?? 0) - 640)
  );
  return sorted[0].href;
}

function mapTrack(track: Resource, included: Resource[]): Song {
  const find = (type: string, id: string) => included.find(r => r.type === type && r.id === id);

  const artists = relatedIds(track, 'artists')
    .map(id => find('artists', id)?.attributes?.name)
    .filter(Boolean) as string[];

  const album = relatedIds(track, 'albums').map(id => find('albums', id)).find(Boolean);
  const coverId = album ? relatedIds(album, 'coverArt')[0] : undefined;
  const cover = coverId ? find('artworks', coverId) : undefined;

  const title: string = track.attributes?.title ?? 'Unknown Title';
  const version: string | undefined = track.attributes?.version;

  return {
    title: version && !title.toLowerCase().includes(version.toLowerCase()) ? `${title} (${version})` : title,
    artist: artists.length > 0 ? artists.join(', ') : 'Unknown Artist',
    album: album?.attributes?.title,
    albumArt: pickCoverUrl(cover),
    isrc: track.attributes?.isrc,
    tidalUrl: `https://tidal.com/track/${track.id}`
  };
}

function mapDocument(doc: Document): Song[] {
  const tracks = Array.isArray(doc.data) ? doc.data : [doc.data];
  return tracks
    .filter(t => t.type === 'tracks')
    .map(t => mapTrack(t, doc.included ?? []));
}

async function getTracksByIds(ids: string[]): Promise<Song[]> {
  if (ids.length === 0) return [];
  const doc = await getWithDetails('/tracks', { 'filter[id]': ids.join(',') });
  if (!doc) return [];
  const songs = mapDocument(doc);
  // Keep search ranking order
  return ids
    .map(id => songs.find(s => s.tidalUrl?.endsWith(`/track/${id}`)))
    .filter(Boolean) as Song[];
}

export async function searchTidal(query: string, limit: number = 10): Promise<Song[]> {
  if (!hasCredentials()) return [];
  try {
    const response = await tidalGet('/searchResults', { 'filter[query]': query, include: 'tracks' });
    if (!response.ok) {
      console.log(`Tidal: search failed with status ${response.status}`);
      return [];
    }

    const doc = await response.json() as Document;
    const result = Array.isArray(doc.data) ? doc.data[0] : doc.data;
    const ids = (result ? relatedIds(result, 'tracks') : []).slice(0, limit);
    const songs = await getTracksByIds(ids);
    console.log(`Tidal found ${songs.length} results for "${query}"`);
    return songs;
  } catch (error) {
    console.error('Tidal search error:', error);
    return [];
  }
}

export async function getTidalTrack(trackId: string): Promise<Song | null> {
  if (!hasCredentials()) return null;
  try {
    const doc = await getWithDetails(`/tracks/${encodeURIComponent(trackId)}`, {});
    return doc ? mapDocument(doc)[0] ?? null : null;
  } catch (error) {
    console.error('Tidal track lookup error:', error);
    return null;
  }
}

export async function getTidalTrackByIsrc(isrc: string): Promise<Song | null> {
  if (!hasCredentials()) return null;
  try {
    const doc = await getWithDetails('/tracks', { 'filter[isrc]': isrc });
    if (!doc) return null;
    // One ISRC can appear on several releases (single, album, deluxe); use the most popular
    const tracks = (Array.isArray(doc.data) ? doc.data : [doc.data])
      .filter(t => t.type === 'tracks')
      .sort((a, b) => (b.attributes?.popularity ?? 0) - (a.attributes?.popularity ?? 0));
    return tracks[0] ? mapTrack(tracks[0], doc.included ?? []) : null;
  } catch (error) {
    console.error('Tidal ISRC lookup error:', error);
    return null;
  }
}
