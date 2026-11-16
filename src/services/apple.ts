import { Song } from '../types';

interface ITunesSearchResponse {
  resultCount: number;
  results: any[];
}

interface ITunesArtist {
  artistId: number;
  artistName: string;
}

interface ITunesTrack {
  trackName: string;
  artistName: string;
  collectionName: string;
  artworkUrl100: string;
  trackViewUrl: string;
  isrc?: string;
  wrapperType: string;
}

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}

// Exact title matches first so variants (live, remix) don't win the merge
function exactTitlesFirst(songs: Song[], songTitle: string): Song[] {
  const target = normalizeText(songTitle);
  return [...songs].sort((a, b) =>
    Number(normalizeText(b.title) === target) - Number(normalizeText(a.title) === target)
  );
}

function titleMatches(title1: string, title2: string): boolean {
  const t1 = normalizeText(title1);
  const t2 = normalizeText(title2);
  return t1 === t2 || t1.includes(t2) || t2.includes(t1);
}

function artistContains(trackArtist: string, searchArtist: string): boolean {
  const a1 = normalizeText(trackArtist);
  const a2 = normalizeText(searchArtist);
  if (!a1 || !a2) return false;
  return a1 === a2 || a1.includes(a2) || a2.includes(a1);
}

function mapTrack(track: ITunesTrack): Song {
  return {
    title: track.trackName,
    artist: track.artistName,
    album: track.collectionName,
    albumArt: track.artworkUrl100,
    isrc: track.isrc,
    appleMusicUrl: track.trackViewUrl.replace('&uo=4', '')
  };
}

async function searchByArtistCatalog(artistName: string, limit: number): Promise<Song[]> {
  const artistId = await findArtistId(artistName);
  if (!artistId) {
    console.log(`Apple Music: Artist "${artistName}" not found`);
    return [];
  }
  console.log(`Apple Music: Found artist ID ${artistId}`);

  const songs = await getSongsByArtist(artistId, limit);
  console.log(`Apple Music: Artist has ${songs.length} songs`);
  return songs;
}

export async function searchAppleTerm(term: string, limit: number = 25): Promise<Song[]> {
  try {
    const response = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&media=music&entity=song&limit=${limit}`
    );

    if (!response.ok) {
      console.log(`Apple Music: Term search failed with status ${response.status}`);
      return [];
    }

    const data = await response.json() as ITunesSearchResponse;
    return (data.results || [])
      .filter((track: ITunesTrack) => track.wrapperType === 'track')
      .map(mapTrack);
  } catch (error) {
    console.error('Apple Music term search error:', error);
    return [];
  }
}

export async function getAppleTrack(trackId: string, country: string = 'us'): Promise<Song | null> {
  try {
    const response = await fetch(
      `https://itunes.apple.com/lookup?id=${encodeURIComponent(trackId)}&country=${encodeURIComponent(country)}&entity=song`
    );

    if (!response.ok) {
      console.log(`Apple Music: Track lookup failed with status ${response.status}`);
      return null;
    }

    const data = await response.json() as ITunesSearchResponse;
    const track = (data.results || []).find((t: ITunesTrack) => t.wrapperType === 'track');
    return track ? mapTrack(track) : null;
  } catch (error) {
    console.error('Apple Music track lookup error:', error);
    return null;
  }
}

export async function searchAppleMusic(songTitle: string, artistName: string, limit: number = 200): Promise<Song[]> {
  try {
    console.log(`Apple Music: Searching for "${songTitle}" by "${artistName}"`);

    const [termSongs, catalogSongs] = await Promise.all([
      searchAppleTerm(`${songTitle} ${artistName}`.trim()),
      searchByArtistCatalog(artistName, limit)
    ]);

    const seenUrls = new Set<string>();
    const songs = [...termSongs, ...catalogSongs].filter(song => {
      if (!song.appleMusicUrl || seenUrls.has(song.appleMusicUrl)) return false;
      seenUrls.add(song.appleMusicUrl);
      return true;
    });

    let filteredCount = 0;
    const filtered = songs.filter(song => {
      const titleMatch = titleMatches(song.title, songTitle);
      const artistMatch = artistContains(song.artist, artistName);
      if (!titleMatch && artistMatch) {
        filteredCount++;
      }
      return titleMatch && artistMatch;
    });
    
    if (filteredCount > 0) {
      console.log(`Apple Music: Filtered out ${filteredCount} songs that didn't match title`);
    }
    console.log(`Apple Music: Found ${filtered.length} matching songs`);
    
    return exactTitlesFirst(filtered, songTitle);
  } catch (error) {
    console.error('Apple Music search error:', error);
    return [];
  }
}

async function findArtistId(artistName: string): Promise<number | null> {
  const response = await fetch(
    `https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&media=music&entity=musicArtist&limit=5`
  );

  if (response.status === 429) {
    console.log(`Apple Music: Rate limited (429) on artist search`);
    return null;
  }

  if (!response.ok) {
    console.log(`Apple Music: Artist search failed with status ${response.status}`);
    return null;
  }

  const data = await response.json() as ITunesSearchResponse;
  
  if (!data.results || data.results.length === 0) {
    console.log(`Apple Music: Artist search returned no results`);
    return null;
  }

  const normalizedArtist = normalizeText(artistName);
  const matchingArtist = data.results.find((artist: ITunesArtist) => {
    const normalized = normalizeText(artist.artistName);
    return normalized === normalizedArtist || normalized.includes(normalizedArtist) || normalizedArtist.includes(normalized);
  });

  return matchingArtist?.artistId || null;
}

async function getSongsByArtist(artistId: number, limit: number): Promise<Song[]> {
  const response = await fetch(
    `https://itunes.apple.com/lookup?id=${artistId}&entity=song&limit=${limit}`
  );

  if (response.status === 429) {
    console.log(`Apple Music: Rate limited (429) on artist songs lookup`);
    return [];
  }

  if (!response.ok) {
    console.log(`Apple Music: Artist songs lookup failed with status ${response.status}`);
    return [];
  }

  const data = await response.json() as ITunesSearchResponse;
  
  if (!data.results || data.results.length === 0) {
    return [];
  }

  return data.results
    .filter((track: ITunesTrack) => track.wrapperType === 'track')
    .map(mapTrack);
}
