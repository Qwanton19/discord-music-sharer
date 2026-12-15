import { Song, MusicService } from './types';
import { searchSpotify } from './services/spotify';
import { searchYouTubeMusic, searchYouTubeCandidates } from './services/youtube';
import { searchAppleMusic, searchAppleTerm } from './services/apple';
import { searchTidal, getTidalTrackByIsrc } from './services/tidal';

interface CachedSearch {
  songs: Song[];
  timestamp: number;
}

const searchCache = new Map<string, CachedSearch>();
const CACHE_TTL = 5 * 60 * 1000;

function normalizeQuery(song: string, artist?: string): string {
  const parts = [song];
  if (artist) parts.push(artist);
  return parts.join(' ').toLowerCase().trim();
}

function getSongsFromCache(key: string): Song[] | null {
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.songs;
  }
  searchCache.delete(key);
  return null;
}

function cacheSongs(key: string, songs: Song[]): void {
  searchCache.set(key, { songs, timestamp: Date.now() });
}

export async function searchSong(
  songTitle: string,
  artistName?: string,
  service: MusicService = 'all'
): Promise<Song[]> {
  const query = normalizeQuery(songTitle, artistName);
  const cacheKey = `${query}:all`;
  
  const cached = getSongsFromCache(cacheKey);
  if (cached) {
    console.log(`Returning cached results for "${query}"`);
    return cached;
  }

  console.log(`Searching for "${query}"...`);

  const [spotifyResults, ytResults, appleResults, tidalResults] = await Promise.all([
    searchSpotify(artistName ? `${songTitle} artist:${artistName}` : songTitle).catch(e => {
      console.error('Spotify search error:', e);
      return [];
    }),
    searchYouTubeMusic(artistName ? `${songTitle} ${artistName}` : songTitle, songTitle, artistName).catch(e => {
      console.error('YouTube Music search error:', e);
      return [];
    }),
    searchAppleMusic(songTitle, artistName || '').catch(e => {
      console.error('Apple Music search error:', e);
      return [];
    }),
    searchTidal(artistName ? `${songTitle} ${artistName}` : songTitle).catch(e => {
      console.error('Tidal search error:', e);
      return [];
    })
  ]);

  console.log(`Results: Spotify=${spotifyResults.length}, YouTube=${ytResults.length}, Apple=${appleResults.length}, Tidal=${tidalResults.length}`);
  console.log('Spotify top results:', spotifyResults.slice(0, 3).map(s => `"${s.title}" by ${s.artist}`));
  console.log('YouTube top results:', ytResults.slice(0, 3).map(s => `"${s.title}" by ${s.artist}`));
  console.log('Apple top results:', appleResults.slice(0, 3).map(s => `"${s.title}" by ${s.artist}`));
  console.log('Tidal top results:', tidalResults.slice(0, 3).map(s => `"${s.title}" by ${s.artist}`));

  let songs = [...spotifyResults, ...ytResults, ...appleResults, ...tidalResults];
  
  console.log(`Total songs before merge: ${songs.length}`);

  const mergedSongs = mergeAndDeduplicate(songs);
  
  console.log(`Songs after merge: ${mergedSongs.length}`);
  console.log('Top merged results:', mergedSongs.slice(0, 3).map(s => 
    `"${s.title}" by ${s.artist} [Spotify: ${!!s.spotifyUrl}, YT: ${!!s.youtubeMusicUrl}, Apple: ${!!s.appleMusicUrl}, Tidal: ${!!s.tidalUrl}]`
  ));
  
  const scoredResults = scoreResults(mergedSongs, songTitle, artistName);

  if (scoredResults.length > 0) {
    await fillMissingLinks(scoredResults[0]);
    applySearchFallbacks(scoredResults[0]);
    console.log('Top result after gap-fill:',
      `"${scoredResults[0].title}" by ${scoredResults[0].artist} [fallbacks: ${scoredResults[0].searchFallbacks?.join(', ') || 'none'}]`
    );
  }
  
  cacheSongs(cacheKey, scoredResults);
  
  return scoredResults;
}

function normalizeForMerge(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function artistsMatch(artist1: string, artist2: string): boolean {
  const a1 = normalizeForMerge(artist1);
  const a2 = normalizeForMerge(artist2);
  
  if (a1 === a2) return true;
  
  const hasCollaborator1 = artist1.toLowerCase().includes(',') || artist1.toLowerCase().includes('feat');
  const hasCollaborator2 = artist2.toLowerCase().includes(',') || artist2.toLowerCase().includes('feat');
  
  if (hasCollaborator1 || hasCollaborator2) {
    if (a1.includes(a2) || a2.includes(a1)) return true;
  }
  
  const variations: Record<string, string[]> = {
    'rachel platten': ['rachel prancer'],
    'rachel prancer': ['rachel platten'],
  };
  
  for (const [canonical, alts] of Object.entries(variations)) {
    if ((a1 === canonical || alts.some(alt => a1 === alt)) &&
        (a2 === canonical || alts.some(alt => a2 === alt))) {
      return true;
    }
  }
  
  return false;
}

function mergeAndDeduplicate(songs: Song[]): Song[] {
  const mergedSongs: Song[] = [];
  
  for (const song of songs) {
    const normalizedTitle = normalizeForMerge(song.title);
    const normalizedArtist = normalizeForMerge(song.artist);
    const isUnknownArtist = normalizedArtist === 'unknown artist';
    const hasCleanTitle = !song.title.toLowerCase().includes(' by ') && !song.title.toLowerCase().includes('(');
    
    let foundMatch = false;
    
    if (song.isrc) {
      const existing = mergedSongs.find(s => s.isrc === song.isrc);
      if (existing) {
        mergeSongUrls(existing, song);
        foundMatch = true;
      }
    }
    
    if (!foundMatch) {
      for (const existing of mergedSongs) {
        const existingTitle = normalizeForMerge(existing.title);
        const existingArtist = normalizeForMerge(existing.artist);
        const existingIsUnknown = existingArtist === 'unknown artist';
        const existingHasCleanTitle = !existing.title.toLowerCase().includes(' by ') && !existing.title.toLowerCase().includes('(');
        
        const exactTitleMatch = normalizedTitle === existingTitle;
        const partialTitleMatch = normalizedTitle.includes(existingTitle) || existingTitle.includes(normalizedTitle);
        
        if (!exactTitleMatch && !partialTitleMatch) continue;
        
        if (exactTitleMatch && !existingIsUnknown && !isUnknownArtist) {
          if (artistsMatch(song.artist, existing.artist)) {
            console.log(`Merging exact title+artist match: "${song.title}" by ${song.artist} with "${existing.title}" by ${existing.artist}`);
            mergeSongUrls(existing, song);
            if (hasCleanTitle && !existingHasCleanTitle) {
              existing.youtubeMusicUrl = song.youtubeMusicUrl;
            }
            foundMatch = true;
            break;
          }
        }
        
        if (isUnknownArtist || existingIsUnknown) {
          if (exactTitleMatch) {
            console.log(`Merging exact title match with unknown artist: "${song.title}" (${song.artist}) with "${existing.title}" (${existing.artist})`);
            mergeSongUrls(existing, song);
            foundMatch = true;
            break;
          }
        }
        
        if (partialTitleMatch && !exactTitleMatch) {
          if (artistsMatch(song.artist, existing.artist)) {
            console.log(`Merging partial title+artist match: "${song.title}" by ${song.artist} ~= ${existing.artist}`);
            mergeSongUrls(existing, song);
            foundMatch = true;
            break;
          }
        }
      }
    }
    
    if (!foundMatch) {
      mergedSongs.push({ ...song });
    }
  }
  
  return mergedSongs;
}

function mergeSongUrls(target: Song, source: Song): void {
  // Keep the first link found; later matches are often remixes or live versions
  if (source.spotifyUrl && !target.spotifyUrl) target.spotifyUrl = source.spotifyUrl;
  if (source.appleMusicUrl && !target.appleMusicUrl) target.appleMusicUrl = source.appleMusicUrl;
  if (source.youtubeMusicUrl && !target.youtubeMusicUrl) target.youtubeMusicUrl = source.youtubeMusicUrl;
  if (source.tidalUrl && !target.tidalUrl) target.tidalUrl = source.tidalUrl;
  if (source.albumArt && !target.albumArt) target.albumArt = source.albumArt;
  if (source.album && !target.album) target.album = source.album;
  if (source.isrc && !target.isrc) target.isrc = source.isrc;
  if (target.artist === 'Unknown Artist' && source.artist !== 'Unknown Artist') {
    target.artist = source.artist;
  }
}

function scoreResults(songs: Song[], songTitle: string, artistName?: string): Song[] {
  if (songs.length === 0) return [];

  const withPlatformCount = songs.map(song => ({
    song,
    platforms: [song.spotifyUrl, song.youtubeMusicUrl, song.appleMusicUrl, song.tidalUrl].filter(Boolean).length
  }));

  withPlatformCount.sort((a, b) => {
    if (b.platforms !== a.platforms) return b.platforms - a.platforms;
    const aExact = normalizeForMerge(a.song.title) === normalizeForMerge(songTitle);
    const bExact = normalizeForMerge(b.song.title) === normalizeForMerge(songTitle);
    if (aExact && !bExact) return -1;
    if (!aExact && bExact) return 1;
    return 0;
  });

  return withPlatformCount.map(item => item.song);
}

export function cleanTitle(title: string): string {
  const cleaned = title
    .replace(/\s*[([](feat\.?|ft\.?|featuring|with)\s[^)\]]*[)\]]/gi, '')
    .replace(/\s*\[[^\]]*\]/g, '')
    .replace(/\s*\([^)]*(remaster|version|edit|mono|stereo|deluxe)[^)]*\)/gi, '')
    .replace(/\s+-\s+[^-]*(remaster|version|edit|mix|live|mono|stereo|single|radio|deluxe).*$/i, '')
    .trim();
  return cleaned || title;
}

export function primaryArtist(artist: string): string {
  const first = artist.split(/\s*(?:,|&|\bfeat\.?\s|\bft\.?\s|\bfeaturing\s)\s*/i)[0].trim();
  return first || artist;
}

// Prefers exact cleaned-title matches over substring ones so "Love" doesn't pick "Love Story"
function pickBestMatch(candidates: Song[], target: Song): Song | undefined {
  const targetTitle = normalizeForMerge(cleanTitle(target.title));
  const targetArtist = normalizeForMerge(primaryArtist(target.artist));
  if (!targetTitle) return undefined;

  const artistOk = (candidate: Song) => {
    const candidateArtist = normalizeForMerge(candidate.artist);
    if (!candidateArtist || candidateArtist === 'unknown artist') return false;
    return artistsMatch(candidate.artist, target.artist) ||
      (!!targetArtist && candidateArtist.includes(targetArtist));
  };

  const withArtist = candidates.filter(artistOk);
  const exact = withArtist.find(c => normalizeForMerge(cleanTitle(c.title)) === targetTitle);
  if (exact) return exact;

  return withArtist.find(c => {
    const candidateTitle = normalizeForMerge(cleanTitle(c.title));
    return !!candidateTitle && (candidateTitle.includes(targetTitle) || targetTitle.includes(candidateTitle));
  });
}

async function fillMissingLinks(song: Song): Promise<void> {
  const title = cleanTitle(song.title);
  const artist = primaryArtist(song.artist);
  const query = `${title} ${artist}`;
  const tasks: Promise<void>[] = [];

  if (!song.spotifyUrl) {
    tasks.push((async () => {
      let match = pickBestMatch(await searchSpotify(`track:"${title}" artist:"${artist}"`), song);
      if (!match) match = pickBestMatch(await searchSpotify(query), song);
      if (match) {
        console.log(`Gap-fill: found Spotify link for "${song.title}"`);
        mergeSongUrls(song, match);
      }
    })().catch(e => console.error('Spotify gap-fill error:', e)));
  }

  if (!song.appleMusicUrl) {
    tasks.push((async () => {
      const match = pickBestMatch(await searchAppleTerm(query), song);
      if (match) {
        console.log(`Gap-fill: found Apple Music link for "${song.title}"`);
        mergeSongUrls(song, match);
      }
    })().catch(e => console.error('Apple Music gap-fill error:', e)));
  }

  if (!song.youtubeMusicUrl) {
    tasks.push((async () => {
      const match = pickBestMatch(await searchYouTubeCandidates(query), song);
      if (match) {
        console.log(`Gap-fill: found YouTube Music link for "${song.title}"`);
        mergeSongUrls(song, match);
      }
    })().catch(e => console.error('YouTube Music gap-fill error:', e)));
  }

  if (!song.tidalUrl) {
    tasks.push((async () => {
      // ISRC is exact; text search can land on remixes or covers
      let match = song.isrc ? await getTidalTrackByIsrc(song.isrc) ?? undefined : undefined;
      if (!match) match = pickBestMatch(await searchTidal(query), song);
      if (match) {
        console.log(`Gap-fill: found Tidal link for "${song.title}"`);
        mergeSongUrls(song, match);
      }
    })().catch(e => console.error('Tidal gap-fill error:', e)));
  }

  await Promise.all(tasks);
}

function applySearchFallbacks(song: Song): void {
  const q = encodeURIComponent(`${cleanTitle(song.title)} ${primaryArtist(song.artist)}`);
  const fallbacks: MusicService[] = song.searchFallbacks ? [...song.searchFallbacks] : [];

  if (!song.spotifyUrl) {
    song.spotifyUrl = `https://open.spotify.com/search/${q}`;
    fallbacks.push('spotify');
  }
  if (!song.appleMusicUrl) {
    song.appleMusicUrl = `https://music.apple.com/us/search?term=${q}`;
    fallbacks.push('apple');
  }
  if (!song.youtubeMusicUrl) {
    song.youtubeMusicUrl = `https://music.youtube.com/search?q=${q}`;
    fallbacks.push('youtube');
  }
  if (!song.tidalUrl) {
    song.tidalUrl = `https://tidal.com/search?q=${q}`;
    fallbacks.push('tidal');
  }

  song.searchFallbacks = fallbacks.length > 0 ? fallbacks : undefined;
}

export function isRealLink(song: Song, service: MusicService): boolean {
  return !song.searchFallbacks?.includes(service);
}

// Builds a shareable song from a pasted link, keeping the pasted platform's link
export async function searchFromLinkedSong(linked: Song, service: Exclude<MusicService, 'all'>): Promise<Song> {
  const results = await searchSong(cleanTitle(linked.title), primaryArtist(linked.artist));
  const song: Song = { ...(pickBestMatch(results, linked) ?? linked) };

  if (service === 'spotify') song.spotifyUrl = linked.spotifyUrl;
  if (service === 'apple') song.appleMusicUrl = linked.appleMusicUrl;
  if (service === 'youtube') song.youtubeMusicUrl = linked.youtubeMusicUrl;
  if (service === 'tidal') song.tidalUrl = linked.tidalUrl;
  song.searchFallbacks = song.searchFallbacks?.filter(s => s !== service);

  await fillMissingLinks(song);
  applySearchFallbacks(song);

  return song;
}
